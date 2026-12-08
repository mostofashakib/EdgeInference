import { setTimeout as delay } from "node:timers/promises";
import type { InferenceClient } from "../../domain/interfaces/index.js";
import type { InferenceEvent, InferenceRequest, InferenceResponse } from "../../domain/models/types.js";
import { normalizeModelName } from "../../domain/utils/modelName.js";

export interface ModelLoader {
  load(model: string): Promise<void>;
  unload(model: string): Promise<void>;
}

export interface ModelSwapOptions {
  /** Models that stay loaded and never take part in swapping. */
  readonly pinnedModels: readonly string[];
  /** The model that holds the swap slot whenever no other model needs it. */
  readonly defaultModel: string;
  /** Idle time before an on-demand model gives the slot back. Negative never gives it back. */
  readonly idleMs: number;
}

/**
 * Keeps pinned models loaded and shares one Ollama slot between the default model and
 * on-demand models. An on-demand model replaces the default model, and the default model
 * returns once the on-demand model has gone idleMs without a request.
 */
export class ModelSwapInferenceClient implements InferenceClient {
  private readonly pinned: Set<string>;
  private readonly defaultModel: string;
  private slot: string;
  private active = 0;
  private lock: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | undefined;
  private waitingForIdle: Array<() => void> = [];

  constructor(
    private readonly inner: InferenceClient,
    private readonly loader: ModelLoader,
    private readonly options: ModelSwapOptions
  ) {
    this.pinned = new Set(options.pinnedModels.map(normalizeModelName));
    this.defaultModel = normalizeModelName(options.defaultModel);
    this.slot = this.defaultModel;
  }

  async generate(request: InferenceRequest, signal?: AbortSignal): Promise<InferenceResponse> {
    const release = await this.claimSlot(request.model);
    try {
      return await this.inner.generate(request, signal);
    } finally {
      release();
    }
  }

  async *stream(request: InferenceRequest, signal?: AbortSignal): AsyncIterable<InferenceEvent> {
    const release = await this.claimSlot(request.model);
    try {
      yield* await this.inner.stream(request, signal);
    } finally {
      release();
    }
  }

  private async claimSlot(requested: string | undefined): Promise<() => void> {
    if (!requested || this.pinned.has(normalizeModelName(requested))) return () => {};
    const model = normalizeModelName(requested);
    clearTimeout(this.idleTimer);
    await this.exclusive(async () => {
      while (this.slot !== model && this.active > 0) {
        await new Promise<void>((resolve) => this.waitingForIdle.push(resolve));
      }
      if (this.slot !== model) {
        await this.unloadQuietly(this.slot);
        this.slot = model;
      }
      this.active++;
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      if (this.active > 0) return;
      const waiting = this.waitingForIdle.splice(0);
      // A waiting request takes the slot next, so the idle wait starts after it instead.
      if (waiting.length === 0) this.scheduleReturnToDefault();
      for (const resume of waiting) resume();
    };
  }

  private scheduleReturnToDefault(): void {
    if (this.slot === this.defaultModel || this.options.idleMs < 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.returnToDefault(), this.options.idleMs);
    this.idleTimer.unref();
  }

  private returnToDefault(): Promise<void> {
    return this.exclusive(async () => {
      if (this.active > 0 || this.slot === this.defaultModel) return;
      const idleModel = this.slot;
      await this.unloadQuietly(idleModel);
      this.slot = this.defaultModel;
      try {
        await this.loader.load(this.defaultModel);
      } catch (error) {
        // The next request for the default model loads it anyway.
        console.error(`Could not reload ${this.defaultModel} after ${idleModel} went idle: ${(error as Error).message}`);
      }
    });
  }

  // Ollama still evicts by its own rules if an unload fails, so the request can go ahead.
  private async unloadQuietly(model: string): Promise<void> {
    try {
      await this.loader.unload(model);
    } catch (error) {
      console.error(`Could not unload ${model} before swapping models: ${(error as Error).message}`);
    }
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lock.then(task);
    this.lock = run.catch(() => {});
    return run;
  }
}

export class OllamaModelLoader implements ModelLoader {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly residentKeepAlive: string | number,
    private readonly unloadTimeoutMs = 30_000
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  async load(model: string): Promise<void> {
    await this.post({ model, keep_alive: this.residentKeepAlive });
  }

  async unload(model: string): Promise<void> {
    await this.post({ model, keep_alive: 0 });
    // Ollama answers before the runner exits. Loading the next model too early makes
    // Ollama evict by its own rules, which can include pinned models.
    const deadline = Date.now() + this.unloadTimeoutMs;
    while (await this.isLoaded(model)) {
      if (Date.now() >= deadline) throw new Error(`${model} was still loaded after ${this.unloadTimeoutMs}ms`);
      await delay(100);
    }
  }

  private async post(body: { model: string; keep_alive: string | number }): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`Ollama returned HTTP ${res.status}: ${await res.text().catch(() => "")}`);
    await res.body?.cancel();
  }

  private async isLoaded(model: string): Promise<boolean> {
    const res = await fetch(`${this.baseUrl}/api/ps`);
    if (!res.ok) throw new Error(`Ollama returned HTTP ${res.status} for /api/ps`);
    const { models } = await res.json() as { models?: Array<{ name: string }> };
    const name = normalizeModelName(model);
    return (models ?? []).some((entry) => normalizeModelName(entry.name) === name);
  }
}
