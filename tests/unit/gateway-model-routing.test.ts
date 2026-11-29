import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { createApp, type AppDependencies } from "../../gateway/src/app.js";
import { BearerTokenAuthenticator } from "../../gateway/src/infrastructure/auth/BearerTokenAuthenticator.js";
import { SharpImageProcessor } from "../../gateway/src/infrastructure/images/SharpImageProcessor.js";
import { loadConfig } from "../../gateway/src/config/AppConfig.js";
import { hashSecretSha256 } from "../../gateway/src/client/cryptoAuth.js";
import {
  FakeInferenceClient,
  FakeQuotaRepository,
  FakeAdmissionController,
  FakeClock,
  FakeMetricsRecorder
} from "../fakes/index.js";

describe("Optional Model Field & Dynamic Routing Lineup", () => {
  const secret = "a".repeat(64);
  const bearerToken = hashSecretSha256(secret);
  let app: FastifyInstance;
  let fakeClient: FakeInferenceClient;

  beforeEach(() => {
    fakeClient = new FakeInferenceClient();
    const fakeQuota = new FakeQuotaRepository();
    const fakeAdmission = new FakeAdmissionController();
    const fakeClock = new FakeClock();
    const fakeMetrics = new FakeMetricsRecorder();

    const config = loadConfig({
      NODE_ENV: "test",
      LLM_API_SECRET: secret,
      LLM_MODEL: "ornith-1.5:35b"
    });

    const imageProcessor = new SharpImageProcessor({
      maxBytes: 4 * 1024 * 1024,
      maxMegapixels: 20,
      allowedFormats: ["jpeg", "png", "webp"]
    });

    const authenticator = new BearerTokenAuthenticator([{ keyId: "test-key", secret }]);

    const deps: AppDependencies = {
      config,
      authenticator,
      inferenceClient: fakeClient,
      quotaRepository: fakeQuota,
      admissionController: fakeAdmission,
      imageProcessor,
      clock: fakeClock,
      metricsRecorder: fakeMetrics
    };

    app = createApp(deps);
  });

  afterEach(async () => {
    await app.close();
  });

  it("respects explicit model when specified by client (backward compatibility)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: `Bearer ${bearerToken}`,
        "content-type": "application/json"
      },
      payload: {
        model: "qwen3.8:27b",
        messages: [{ role: "user", content: "Explain quicksort." }]
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.model).toBe("qwen3.8:27b");
    expect(fakeClient.lastRequest?.model).toBe("qwen3.8:27b");
  });

  it("defaults to ornith-1.5:35b when model is omitted", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: `Bearer ${bearerToken}`,
        "content-type": "application/json"
      },
      payload: {
        messages: [{ role: "user", content: "Good morning!" }]
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.model).toBe("ornith-1.5:35b");
    expect(fakeClient.lastRequest?.model).toBe("ornith-1.5:35b");
  });

  it("respects explicit bonsai-2:4b specified by client (e.g. drFit or vidQ)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: `Bearer ${bearerToken}`,
        "content-type": "application/json"
      },
      payload: {
        model: "bonsai-2:4b",
        messages: [{ role: "user", content: "Estimate macros for this meal." }]
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.model).toBe("bonsai-2:4b");
    expect(fakeClient.lastRequest?.model).toBe("bonsai-2:4b");
  });

  it("forwards any custom model specified by client directly to backend without allowlist restrictions", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: `Bearer ${bearerToken}`,
        "content-type": "application/json"
      },
      payload: {
        model: "custom-local-model:7b",
        messages: [{ role: "user", content: "Hello" }]
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.model).toBe("custom-local-model:7b");
    expect(fakeClient.lastRequest?.model).toBe("custom-local-model:7b");
  });
});
