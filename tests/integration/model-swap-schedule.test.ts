import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../gateway/src/app.js";
import { hashSecretSha256 } from "../../gateway/src/client/cryptoAuth.js";
import { createDependencies } from "../../gateway/src/composition/createDependencies.js";
import { loadConfig } from "../../gateway/src/config/AppConfig.js";

const MINUTE = 60_000;
const MAX_LOADED_MODELS = 2;
const secret = "model-swap-schedule-secret";

/** Ollama's model residency: keep-alive expiry, explicit unloads, and LRU eviction at the model limit. */
class SimulatedOllama {
  // name -> expiry in ms since epoch, or Infinity for keep_alive -1
  readonly loaded = new Map<string, number>();
  readonly evictions: string[] = [];

  models(): string[] {
    this.expire();
    return [...this.loaded.keys()].sort();
  }

  expiry(model: string): number | undefined {
    return this.loaded.get(model);
  }

  handle = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    this.expire();
    const path = new URL(String(url)).pathname;
    if (path === "/api/ps") return Response.json({ models: [...this.loaded.keys()].map((name) => ({ name })) });
    const body = JSON.parse(String(init?.body)) as { model: string; keep_alive?: string | number };
    const model = body.model.includes(":") ? body.model : `${body.model}:latest`;
    if (body.keep_alive === 0) {
      this.loaded.delete(model);
      return Response.json({ model, done: true, done_reason: "unload" });
    }
    this.load(model, body.keep_alive);
    if (path === "/api/chat") {
      return Response.json({ model, message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop" });
    }
    return Response.json({ model, done: true });
  };

  private load(model: string, keepAlive: string | number | undefined): void {
    if (!this.loaded.has(model) && this.loaded.size >= MAX_LOADED_MODELS) {
      const [oldest] = this.loaded.keys();
      this.loaded.delete(oldest!);
      this.evictions.push(oldest!);
    }
    this.loaded.delete(model);
    this.loaded.set(model, Date.now() + toMs(keepAlive ?? "5m"));
  }

  private expire(): void {
    for (const [model, expiresAt] of this.loaded) if (expiresAt <= Date.now()) this.loaded.delete(model);
  }
}

function toMs(keepAlive: string | number): number {
  if (typeof keepAlive === "number") return keepAlive < 0 ? Infinity : keepAlive * 1000;
  const minutes = /^(\d+)m$/.exec(keepAlive);
  if (!minutes) throw new Error(`Simulator does not understand keep_alive ${keepAlive}`);
  return Number(minutes[1]) * MINUTE;
}

describe("swapping qwen4 back after an on-demand model sits idle for 30 minutes", () => {
  let ollama: SimulatedOllama;
  let app: FastifyInstance;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    ollama = new SimulatedOllama();
    vi.stubGlobal("fetch", ollama.handle);
    // The same model settings as the production .env.
    const config = loadConfig({
      NODE_ENV: "test",
      LLM_API_SECRET: secret,
      DATABASE_PATH: ":memory:",
      LLM_MODEL: "qwen4:latest",
      OLLAMA_PINNED_MODELS: "bonsai-2:4b",
      OLLAMA_KEEP_ALIVE_SIDECAR: "-1",
      OLLAMA_KEEP_ALIVE_HEAVY: "30m"
    });
    app = createApp(createDependencies(config));
    // What the launcher preloads at startup.
    ollama.loaded.set("qwen4:latest", Infinity);
    ollama.loaded.set("bonsai-2:4b", Infinity);
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function ask(model: string): Promise<void> {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${hashSecretSha256(secret)}` },
      payload: { model, messages: [{ role: "user", content: "Reply with: ok" }] }
    });
    expect(res.statusCode).toBe(200);
  }

  it("holds gemma for 30 minutes, then puts qwen4 back for good", async () => {
    await ask("gemma4:26b");
    expect(ollama.models()).toEqual(["bonsai-2:4b", "gemma4:26b"]);

    await vi.advanceTimersByTimeAsync(30 * MINUTE - 1000);
    expect(ollama.models()).toEqual(["bonsai-2:4b", "gemma4:26b"]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(ollama.models()).toEqual(["bonsai-2:4b", "qwen4:latest"]);
    expect(ollama.expiry("qwen4:latest")).toBe(Infinity);

    // Nothing unloads the resident pair afterward.
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(ollama.models()).toEqual(["bonsai-2:4b", "qwen4:latest"]);
    expect(ollama.evictions).toEqual([]);
  });

  it("restarts the 30 minutes on every gemma request", async () => {
    await ask("gemma4:26b");
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    await ask("gemma4:26b");

    // 30 minutes after the first request, gemma is still in use.
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(ollama.models()).toEqual(["bonsai-2:4b", "gemma4:26b"]);

    // 30 minutes after the last request, qwen4 is back.
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(ollama.models()).toEqual(["bonsai-2:4b", "qwen4:latest"]);
    expect(ollama.evictions).toEqual([]);
  });

  it("never loads three models, even when on-demand models change", async () => {
    await ask("gemma4:26b");
    await ask("ornith-1.5:35b");
    expect(ollama.models()).toEqual(["bonsai-2:4b", "ornith-1.5:35b"]);
    await ask("bonsai-2:4b");
    expect(ollama.models()).toEqual(["bonsai-2:4b", "ornith-1.5:35b"]);

    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(ollama.models()).toEqual(["bonsai-2:4b", "qwen4:latest"]);
    expect(ollama.evictions).toEqual([]);
  });
});
