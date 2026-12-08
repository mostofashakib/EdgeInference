import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { OllamaInferenceClient } from "../../gateway/src/infrastructure/ollama/OllamaInferenceClient.js";
import { UpstreamServiceError } from "../../gateway/src/domain/errors/index.js";
import type { InferenceEvent } from "../../gateway/src/domain/models/types.js";

describe("OllamaInferenceClient", () => {
  let server: http.Server;
  let serverPort: number;
  let lastHeaders: http.IncomingHttpHeaders;
  let lastRequestBody: unknown;

  beforeEach(async () => {
    // Spin up lightweight mock upstream server
    server = http.createServer((req, res) => {
      lastHeaders = req.headers;
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        try {
          lastRequestBody = JSON.parse(body);
        } catch {
          lastRequestBody = body;
        }

        if (req.url === "/api/chat") {
          const parsed = lastRequestBody as { stream?: boolean; model?: string };
          if (parsed.model === "failing-model") {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Internal Ollama GPU failure" }));
            return;
          }

          if (parsed.stream) {
            res.writeHead(200, { "Content-Type": "application/x-ndjson" });
            res.write('{"model":"qwen3.8:27b","message":{"role":"assistant","content":"","thinking":"Let me think"},"done":false}\n');
            res.write('{"model":"qwen3.8:27b","message":{"role":"assistant","content":"Hi"},"done":false}\n');
            res.write('{"model":"qwen3.8:27b","message":{"role":"assistant","content":" there"},"done":false}\n');
            res.write('{"model":"qwen3.8:27b","message":{"role":"assistant","content":""},"done":true,"done_reason":"length","prompt_eval_count":5,"eval_count":3}\n');
            res.end();
          } else {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                model: "qwen3.8:27b",
                message: { role: "assistant", content: "Mock response text", thinking: "Weighing it" },
                done: true,
                done_reason: "stop",
                prompt_eval_count: 5,
                eval_count: 3
              })
            );
          }
        } else {
          res.writeHead(404);
          res.end("Not Found");
        }
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (typeof addr === "object" && addr) {
          serverPort = addr.port;
        }
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("sends request without forwarding any application authorization header", async () => {
    const client = new OllamaInferenceClient(`http://127.0.0.1:${serverPort}`);

    await client.generate({
      model: "qwen3.8:27b",
      messages: [{ role: "user", content: "Hello" }]
    });

    // Verify upstream never received authorization header
    expect(lastHeaders["authorization"]).toBeUndefined();
    expect(lastRequestBody).toMatchObject({
      model: "qwen3.8:27b",
      messages: [{ role: "user", content: "Hello" }]
    });
  });

  it("applies asymmetric keep-alive and context sizing options for sidecar vs heavy models", async () => {
    const client = new OllamaInferenceClient({
      baseUrl: `http://127.0.0.1:${serverPort}`,
      sidecarModels: ["bonsai-2:4b"],
      sidecarKeepAlive: "-1",
      heavyKeepAlive: "5m",
      defaultNumCtx: 4096
    });

    // Ollama accepts numeric seconds or duration strings, and rejects the string "-1".
    await client.generate({
      model: "bonsai-2:4b",
      messages: [{ role: "user", content: "vidQ test" }]
    });

    expect(lastRequestBody).toMatchObject({
      model: "bonsai-2:4b",
      keep_alive: -1,
      options: {
        num_ctx: 4096,
        use_mmap: true
      }
    });

    // Heavy model: should use keep_alive: "5m"
    await client.generate({
      model: "ornith-1.5:35b",
      messages: [{ role: "user", content: "Genie test" }]
    });

    expect(lastRequestBody).toMatchObject({
      model: "ornith-1.5:35b",
      keep_alive: "5m",
      options: {
        num_ctx: 4096,
        use_mmap: true
      }
    });
  });

  it("keeps configured warm models loaded without capping their context", async () => {
    const client = new OllamaInferenceClient({
      baseUrl: `http://127.0.0.1:${serverPort}`,
      warmModels: ["bonsai-2:4b", "qwen4:latest"],
      sidecarKeepAlive: "-1",
      heavyKeepAlive: "0",
      defaultNumCtx: 8192
    });

    await client.generate({ model: "qwen4:latest", messages: [{ role: "user", content: "Hello" }] });
    expect(lastRequestBody).toMatchObject({ keep_alive: -1, options: { num_ctx: 8192 } });

    await client.generate({ model: "gemma4:26b", messages: [{ role: "user", content: "Hello" }] });
    expect(lastRequestBody).toMatchObject({ keep_alive: 0 });
  });

  it("treats an untagged model name as its latest tag when choosing keep-alive", async () => {
    const client = new OllamaInferenceClient({
      baseUrl: `http://127.0.0.1:${serverPort}`,
      warmModels: ["qwen4:latest"],
      heavyKeepAlive: "30m"
    });
    await client.generate({ model: "qwen4", messages: [{ role: "user", content: "Hello" }] });
    expect(lastRequestBody).toMatchObject({ keep_alive: -1 });
  });

  it("unloads a bonsai model on demand when it is not in the warm list", async () => {
    const client = new OllamaInferenceClient({
      baseUrl: `http://127.0.0.1:${serverPort}`,
      warmModels: ["qwen4:latest"],
      heavyKeepAlive: "0"
    });
    await client.generate({ model: "bonsai-2:4b", messages: [{ role: "user", content: "Hello" }] });
    expect(lastRequestBody).toMatchObject({ keep_alive: 0, options: { num_ctx: 4096 } });
  });

  it("sends numeric keep-alive seconds for streaming sidecar requests", async () => {
    const client = new OllamaInferenceClient(`http://127.0.0.1:${serverPort}`);
    for await (const event of client.stream({
      model: "bonsai-2:4b",
      messages: [{ role: "user", content: "Hello" }]
    })) {
      expect(event.choices).toBeDefined();
    }
    expect(lastRequestBody).toMatchObject({ keep_alive: -1 });
  });

  it("sends configured numeric seconds instead of invalid unitless duration strings", async () => {
    const client = new OllamaInferenceClient({
      baseUrl: `http://127.0.0.1:${serverPort}`,
      heavyKeepAlive: "0"
    });
    await client.generate({
      model: "ornith-1.5:35b",
      messages: [{ role: "user", content: "Hello" }]
    });
    expect(lastRequestBody).toMatchObject({ keep_alive: 0 });
  });

  it("turns Ollama's native reply into an OpenAI chat completion", async () => {
    const client = new OllamaInferenceClient(`http://127.0.0.1:${serverPort}`);

    const res = await client.generate({
      model: "qwen3.8:27b",
      messages: [{ role: "user", content: "Hello" }]
    });

    expect(res.id).toMatch(/^chatcmpl-/);
    expect(res.object).toBe("chat.completion");
    expect(res.choices[0]).toMatchObject({
      index: 0,
      message: { role: "assistant", content: "Mock response text", reasoning: "Weighing it" },
      finish_reason: "stop"
    });
    expect(res.usage).toEqual({ prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
  });

  it("asks Ollama's native endpoint for the requested window and reply cap", async () => {
    const client = new OllamaInferenceClient({ baseUrl: `http://127.0.0.1:${serverPort}`, defaultNumCtx: 8192 });

    await client.generate({
      model: "ornith-1.5:35b",
      messages: [{ role: "user", content: "Hello" }, { role: "assistant", content: "{" }],
      numCtx: 32768,
      maxTokens: 16384,
      temperature: 0.2
    });

    expect(lastRequestBody).toMatchObject({
      model: "ornith-1.5:35b",
      stream: false,
      messages: [{ role: "user", content: "Hello" }, { role: "assistant", content: "{" }],
      options: { num_ctx: 32768, num_predict: 16384, temperature: 0.2, use_mmap: true }
    });
  });

  it("uses the default window when a request names none", async () => {
    const client = new OllamaInferenceClient({ baseUrl: `http://127.0.0.1:${serverPort}`, defaultNumCtx: 8192 });

    await client.generate({ model: "ornith-1.5:35b", messages: [{ role: "user", content: "Hello" }] });

    expect(lastRequestBody).toMatchObject({ options: { num_ctx: 8192 } });
  });

  it("sends images as Ollama's base64 list beside the message text", async () => {
    const client = new OllamaInferenceClient(`http://127.0.0.1:${serverPort}`);

    await client.generate({
      model: "ornith-1.5:35b",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } }
        ]
      }]
    });

    expect(lastRequestBody).toMatchObject({
      messages: [{ role: "user", content: "What is this?", images: ["aW1hZ2U="] }]
    });
  });

  it("streams Ollama's native lines as OpenAI chunks, with reasoning and the finish reason", async () => {
    const client = new OllamaInferenceClient(`http://127.0.0.1:${serverPort}`);

    const events: InferenceEvent[] = [];
    for await (const evt of client.stream({
      model: "qwen3.8:27b",
      messages: [{ role: "user", content: "Hello" }],
      stream: true
    })) {
      events.push(evt);
    }

    expect(lastRequestBody).toMatchObject({ stream: true });
    expect(events.every((evt) => evt.object === "chat.completion.chunk" && evt.id === events[0]!.id)).toBe(true);
    expect(events.map((evt) => evt.choices[0]?.delta.reasoning ?? "").join("")).toBe("Let me think");
    expect(events.map((evt) => evt.choices[0]?.delta.content ?? "").join("")).toBe("Hi there");
    expect(events.at(-1)?.choices[0]?.finish_reason).toBe("length");
    expect(events.slice(0, -1).every((evt) => evt.choices[0]?.finish_reason === null)).toBe(true);
  });

  it("maps upstream server error (500) to UpstreamServiceError", async () => {
    const client = new OllamaInferenceClient(`http://127.0.0.1:${serverPort}`);

    await expect(
      client.generate({
        model: "failing-model",
        messages: [{ role: "user", content: "Hello" }]
      })
    ).rejects.toThrow(UpstreamServiceError);
  });

  it("maps connection failure (offline port) to UpstreamServiceError", async () => {
    // Unused port that will fail connection
    const client = new OllamaInferenceClient("http://127.0.0.1:59999");

    await expect(
      client.generate({
        model: "qwen3.8:27b",
        messages: [{ role: "user", content: "Hello" }]
      })
    ).rejects.toThrow(UpstreamServiceError);
  });
});
