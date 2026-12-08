import type { InferenceClient } from "../../domain/interfaces/index.js";
import { randomUUID } from "node:crypto";
import type {
  ChatMessage,
  InferenceRequest,
  InferenceResponse,
  InferenceEvent
} from "../../domain/models/types.js";
import { UpstreamServiceError } from "../../domain/errors/index.js";
import { normalizeModelName } from "../../domain/utils/modelName.js";

export interface OllamaInferenceClientOptions {
  readonly baseUrl?: string | undefined;
  readonly sidecarModels?: string[] | undefined;
  readonly warmModels?: string[] | undefined;
  readonly sidecarKeepAlive?: string | undefined;
  readonly heavyKeepAlive?: string | undefined;
  readonly defaultNumCtx?: number | undefined;
}

// Unitless strings are invalid Ollama durations. Numeric values represent seconds.
export function toOllamaKeepAlive(keepAlive: string): string | number {
  return /^-?\d+$/.test(keepAlive) ? Number(keepAlive) : keepAlive;
}

export class OllamaInferenceClient implements InferenceClient {
  private readonly baseUrl: string;
  private readonly sidecarModels: Set<string>;
  private readonly warmModels: Set<string>;
  private readonly sidecarKeepAlive: string;
  private readonly heavyKeepAlive: string;
  private readonly defaultNumCtx: number;

  constructor(options: string | OllamaInferenceClientOptions = "http://127.0.0.1:11434") {
    const opts = typeof options === "string" ? { baseUrl: options } : options;
    this.baseUrl = opts.baseUrl || "http://127.0.0.1:11434";
    this.sidecarModels = new Set(opts.sidecarModels || ["bonsai-2:4b"]);
    this.warmModels = new Set((opts.warmModels ?? ["bonsai-2:4b"]).map(normalizeModelName));
    this.sidecarKeepAlive = opts.sidecarKeepAlive ?? "-1";
    this.heavyKeepAlive = opts.heavyKeepAlive ?? "5m";
    this.defaultNumCtx = opts.defaultNumCtx ?? 8192;
  }

  private isSidecarModel(model?: string): boolean {
    if (!model) return false;
    const clean = model.trim().toLowerCase();
    return this.sidecarModels.has(clean) || clean.includes("bonsai");
  }

  private resolveKeepAlive(model?: string): string | number {
    const warm = Boolean(model && this.warmModels.has(normalizeModelName(model)));
    return toOllamaKeepAlive(warm ? this.sidecarKeepAlive : this.heavyKeepAlive);
  }

  private resolveNumCtx(model?: string, requested?: number): number {
    const numCtx = requested ?? this.defaultNumCtx;
    return this.isSidecarModel(model) ? Math.min(numCtx, 4096) : numCtx;
  }

  private mapRequestPayload(request: InferenceRequest, stream: boolean) {
    const keepAlive = this.resolveKeepAlive(request.model);
    const numCtx = this.resolveNumCtx(request.model, request.numCtx);

    return {
      model: request.model,
      messages: request.messages.map(toOllamaMessage),
      stream,
      // Strategy A: Asymmetric Keep-Alive (persist warm models, unload the rest on their own timeout)
      keep_alive: keepAlive,
      // Strategy B & C: Kernel mmap zero-copy & bounded KV cache context sizing.
      // Only the native endpoint honors these. The OpenAI-compatible one ignores num_ctx.
      options: {
        num_ctx: numCtx,
        use_mmap: true,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.maxTokens !== undefined ? { num_predict: request.maxTokens } : {})
      }
    };
  }

  private async dispatchUpstream(payload: unknown, signal?: AbortSignal): Promise<Response> {
    const url = `${this.baseUrl}/api/chat`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
          // Crucial: never forward gateway API secret to Ollama
        },
        body: JSON.stringify(payload),
        signal: signal ?? null
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        throw err;
      }
      throw new UpstreamServiceError(
        `Failed to reach upstream Ollama at ${this.baseUrl}: ${(err as Error).message}`
      );
    }

    if (!res.ok) {
      const errorText = await res.text().catch(() => "Unknown upstream error");
      throw new UpstreamServiceError(
        `Upstream Ollama returned HTTP ${res.status}: ${errorText}`
      );
    }

    return res;
  }

  async generate(request: InferenceRequest, signal?: AbortSignal): Promise<InferenceResponse> {
    const payload = this.mapRequestPayload(request, false);
    const res = await this.dispatchUpstream(payload, signal);

    let reply: OllamaChatLine;
    try {
      reply = (await res.json()) as OllamaChatLine;
    } catch (err) {
      throw new UpstreamServiceError(
        `Failed to parse upstream response JSON: ${(err as Error).message}`
      );
    }
    if (reply.error) throw new UpstreamServiceError(`Upstream Ollama failed: ${reply.error}`);

    const thinking = reply.message?.thinking;
    const promptTokens = reply.prompt_eval_count;
    const completionTokens = reply.eval_count;
    return {
      id: completionId(),
      object: "chat.completion",
      created: nowSeconds(),
      model: reply.model ?? request.model ?? "",
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: reply.message?.content ?? "",
          ...(thinking ? { reasoning: thinking } : {})
        },
        finish_reason: finishReason(reply.done_reason)
      }],
      usage: promptTokens !== undefined && completionTokens !== undefined
        ? { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens }
        : undefined
    };
  }

  /** Reads Ollama's newline-delimited JSON and yields OpenAI chat completion chunks. */
  async *stream(request: InferenceRequest, signal?: AbortSignal): AsyncIterable<InferenceEvent> {
    const payload = this.mapRequestPayload(request, true);
    const res = await this.dispatchUpstream(payload, signal);

    if (!res.body) {
      throw new UpstreamServiceError("Upstream Ollama returned empty response stream body");
    }

    const id = completionId();
    const created = nowSeconds();
    const chunk = (line: OllamaChatLine, finish: InferenceEvent["choices"][number]["finish_reason"]): InferenceEvent => {
      const content = line.message?.content;
      const reasoning = line.message?.thinking;
      return {
        id,
        object: "chat.completion.chunk",
        created,
        model: line.model ?? request.model ?? "",
        choices: [{
          index: 0,
          delta: {
            ...(content ? { content } : {}),
            ...(reasoning ? { reasoning } : {})
          },
          finish_reason: finish
        }]
      };
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        // Keep the last partial line in buffer
        buffer = lines.pop() ?? "";

        for (const raw of lines) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          let line: OllamaChatLine;
          try {
            line = JSON.parse(trimmed) as OllamaChatLine;
          } catch {
            continue;
          }
          if (line.error) throw new UpstreamServiceError(`Upstream Ollama failed: ${line.error}`);
          if (line.done) {
            yield chunk(line, finishReason(line.done_reason));
            return;
          }
          if (line.message?.content || line.message?.thinking) yield chunk(line, null);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}

/** One reply, or one line of a streamed reply, from Ollama's native /api/chat. */
interface OllamaChatLine {
  model?: string;
  message?: { content?: string; thinking?: string };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

/** Ollama's native chat takes text as one string and images as bare base64 beside it. */
function toOllamaMessage(message: ChatMessage): { role: ChatMessage["role"]; content: string; images?: string[] } {
  if (typeof message.content === "string") return { role: message.role, content: message.content };
  const text: string[] = [];
  const images: string[] = [];
  for (const part of message.content) {
    if (part.type === "text") text.push(part.text);
    else images.push(part.image_url.url.replace(/^data:[^;]+;base64,/, ""));
  }
  return { role: message.role, content: text.join("\n"), ...(images.length > 0 ? { images } : {}) };
}

function finishReason(doneReason: string | undefined): "stop" | "length" {
  return doneReason === "length" ? "length" : "stop";
}

function completionId(): string {
  return `chatcmpl-${randomUUID()}`;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
