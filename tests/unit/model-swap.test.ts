import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDependencies } from "../../gateway/src/composition/createDependencies.js";
import { loadConfig } from "../../gateway/src/config/AppConfig.js";
import type { InferenceClient } from "../../gateway/src/domain/interfaces/index.js";
import type { InferenceRequest, InferenceResponse } from "../../gateway/src/domain/models/types.js";
import { keepAliveToMs } from "../../gateway/src/domain/utils/keepAlive.js";
import {
  ModelSwapInferenceClient,
  OllamaModelLoader,
  type ModelLoader
} from "../../gateway/src/infrastructure/ollama/ModelSwapInferenceClient.js";

const IDLE_MS = 30 * 60_000;

function request(model: string): InferenceRequest {
  return { model, messages: [{ role: "user", content: "Hello" }] };
}

function reply(model: string): InferenceResponse {
  return {
    id: "id", object: "chat.completion", created: 0, model,
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
  };
}

function setup() {
  const calls: string[] = [];
  const loader: ModelLoader = {
    load: async (model) => { calls.push(`load ${model}`); },
    unload: async (model) => { calls.push(`unload ${model}`); }
  };
  const inner: InferenceClient = {
    generate: async (req) => { calls.push(`generate ${req.model}`); return reply(req.model!); },
    async *stream(req) { calls.push(`stream ${req.model}`); yield { ...reply(req.model!), object: "chat.completion.chunk", choices: [] }; }
  };
  const client = new ModelSwapInferenceClient(inner, loader, {
    pinnedModels: ["bonsai-2:4b"], defaultModel: "qwen4:latest", idleMs: IDLE_MS
  });
  return { calls, client };
}

describe("sharing one model slot between the default model and on-demand models", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("unloads the default model before an on-demand model runs", async () => {
    const { calls, client } = setup();
    await client.generate(request("gemma4:26b"));
    expect(calls).toEqual(["unload qwen4:latest", "generate gemma4:26b"]);
  });

  it("swaps the default model back after the on-demand model sits idle", async () => {
    const { calls, client } = setup();
    await client.generate(request("gemma4:26b"));
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(calls).not.toContain("load qwen4:latest");
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.slice(-2)).toEqual(["unload gemma4:26b", "load qwen4:latest"]);
  });

  it("restarts the idle wait on every on-demand request", async () => {
    const { calls, client } = setup();
    await client.generate(request("gemma4:26b"));
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1000);
    await client.generate(request("gemma4:26b"));
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1000);
    expect(calls).toEqual(["unload qwen4:latest", "generate gemma4:26b", "generate gemma4:26b"]);
  });

  it("swaps straight back when the default model is requested", async () => {
    const { calls, client } = setup();
    await client.generate(request("gemma4:26b"));
    await client.generate(request("qwen4"));
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(calls).toEqual(["unload qwen4:latest", "generate gemma4:26b", "unload gemma4:26b", "generate qwen4"]);
  });

  it("replaces one on-demand model with another", async () => {
    const { calls, client } = setup();
    await client.generate(request("gemma4:26b"));
    await client.generate(request("ornith-1.5:35b"));
    expect(calls.slice(-2)).toEqual(["unload gemma4:26b", "generate ornith-1.5:35b"]);
  });

  it("never unloads or swaps for pinned models", async () => {
    const { calls, client } = setup();
    await client.generate(request("gemma4:26b"));
    await client.generate(request("bonsai-2:4b"));
    expect(calls).toEqual(["unload qwen4:latest", "generate gemma4:26b", "generate bonsai-2:4b"]);
  });

  it("swaps for streamed requests and waits for the stream to finish before the idle wait", async () => {
    const { calls, client } = setup();
    const stream = await client.stream(request("gemma4:26b"));
    for await (const event of stream) expect(event.model).toBe("gemma4:26b");
    expect(calls).toEqual(["unload qwen4:latest", "stream gemma4:26b"]);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(calls.slice(-1)).toEqual(["load qwen4:latest"]);
  });

  it("waits for a running request before swapping its model out", async () => {
    const calls: string[] = [];
    let finishFirst!: () => void;
    const inner: InferenceClient = {
      generate: async (req) => {
        calls.push(`start ${req.model}`);
        if (req.model === "gemma4:26b") await new Promise<void>((resolve) => { finishFirst = resolve; });
        calls.push(`end ${req.model}`);
        return reply(req.model!);
      },
      stream: () => { throw new Error("unused"); }
    };
    const loader: ModelLoader = { load: async () => {}, unload: async (model) => { calls.push(`unload ${model}`); } };
    const client = new ModelSwapInferenceClient(inner, loader, { pinnedModels: [], defaultModel: "qwen4:latest", idleMs: IDLE_MS });
    const first = client.generate(request("gemma4:26b"));
    await vi.advanceTimersByTimeAsync(0);
    const second = client.generate(request("qwen4:latest"));
    await vi.advanceTimersByTimeAsync(0);
    finishFirst();
    await Promise.all([first, second]);
    expect(calls).toEqual(["unload qwen4:latest", "start gemma4:26b", "end gemma4:26b", "unload gemma4:26b", "start qwen4:latest", "end qwen4:latest"]);
  });
});

describe("reading Ollama keep-alive durations", () => {
  it.each([
    ["30m", 1_800_000], ["1h30m", 5_400_000], ["90s", 90_000], ["0", 0], ["3600", 3_600_000], ["-1", -1], ["-1m", -1]
  ])("reads %s as %s ms", (value, ms) => {
    expect(keepAliveToMs(value)).toBe(ms);
  });

  it("rejects durations Ollama does not understand", () => {
    expect(() => keepAliveToMs("thirty minutes")).toThrow(/OLLAMA_KEEP_ALIVE_HEAVY/);
  });
});

describe("loading and unloading models in Ollama", () => {
  let server: http.Server;
  let baseUrl: string;
  let loaded: string[];
  let bodies: unknown[];

  beforeEach(async () => {
    loaded = ["qwen4:latest", "bonsai-2:4b"];
    bodies = [];
    server = http.createServer((req, res) => {
      if (req.url === "/api/ps") {
        res.end(JSON.stringify({ models: loaded.map((name) => ({ name })) }));
        return;
      }
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const body = JSON.parse(raw) as { model: string; keep_alive: number };
        bodies.push(body);
        // Ollama answers before the runner is gone, so the model lingers briefly.
        if (body.keep_alive === 0) setTimeout(() => { loaded = loaded.filter((name) => name !== body.model); }, 50);
        else loaded.push(body.model);
        res.end(JSON.stringify({ done: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("unloads a model and waits until Ollama no longer lists it", async () => {
    await new OllamaModelLoader(baseUrl, -1).unload("qwen4:latest");
    expect(bodies).toEqual([{ model: "qwen4:latest", keep_alive: 0 }]);
    expect(loaded).toEqual(["bonsai-2:4b"]);
  });

  it("loads a model with the resident keep-alive", async () => {
    await new OllamaModelLoader(baseUrl, -1).load("gemma4:26b");
    expect(bodies).toEqual([{ model: "gemma4:26b", keep_alive: -1 }]);
  });
});

it("routes gateway inference through the model swap slot", () => {
  const config = loadConfig({ LLM_API_SECRET: "secret", DATABASE_PATH: ":memory:" });
  expect(createDependencies(config).inferenceClient).toBeInstanceOf(ModelSwapInferenceClient);
});
