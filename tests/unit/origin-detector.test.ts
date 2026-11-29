import { describe, it, expect } from "vitest";
import { detectRequestOrigin } from "../../gateway/src/application/OriginDetector.js";
import { createApp, type AppDependencies } from "../../gateway/src/app.js";
import { loadConfig } from "../../gateway/src/config/AppConfig.js";
import { BearerTokenAuthenticator } from "../../gateway/src/infrastructure/auth/BearerTokenAuthenticator.js";
import { CloudflareAccessValidator } from "../../gateway/src/infrastructure/auth/CloudflareAccessValidator.js";
import { hashSecretSha256 } from "../../gateway/src/client/cryptoAuth.js";
import {
  FakeInferenceClient,
  FakeQuotaRepository,
  FakeAdmissionController,
  FakeImageProcessor,
  FakeClock,
  FakeMetricsRecorder
} from "../fakes/index.js";

describe("OriginDetector: Fast-Path Network Origin Classification", () => {
  describe("Pure Core: detectRequestOrigin()", () => {
    it("classifies direct loopback 127.0.0.1 as host with direct_loopback hops", () => {
      const result = detectRequestOrigin({}, "127.0.0.1");

      expect(result.origin).toBe("host");
      expect(result.isHost).toBe(true);
      expect(result.isRemote).toBe(false);
      expect(result.hops).toBe("direct_loopback");
      expect(result.clientIp).toBe("127.0.0.1");
    });

    it("classifies direct IPv6 loopback ::1 as host", () => {
      const result = detectRequestOrigin({}, "::1");

      expect(result.origin).toBe("host");
      expect(result.isHost).toBe(true);
      expect(result.hops).toBe("direct_loopback");
    });

    it("classifies mapped IPv4 loopback ::ffff:127.0.0.1 as host", () => {
      const result = detectRequestOrigin({}, "::ffff:127.0.0.1");

      expect(result.origin).toBe("host");
      expect(result.isHost).toBe(true);
      expect(result.hops).toBe("direct_loopback");
    });

    it("classifies Cloudflare Tunnel requests as remote via CF-Connecting-IP", () => {
      const result = detectRequestOrigin(
        {
          "cf-connecting-ip": "198.51.100.42",
          "cf-ray": "8e37a24c5b1d-ORD"
        },
        "127.0.0.1"
      );

      expect(result.origin).toBe("remote");
      expect(result.isHost).toBe(false);
      expect(result.isRemote).toBe(true);
      expect(result.clientIp).toBe("198.51.100.42");
      expect(result.hops).toBe("cloudflare_tunnel");
      expect(result.reason).toContain("Cloudflare");
    });

    it("classifies Cloudflare Tunnel requests when only cf-ray is present", () => {
      const result = detectRequestOrigin(
        { "cf-ray": "8e37a24c5b1d-ORD" },
        "127.0.0.1"
      );

      expect(result.origin).toBe("remote");
      expect(result.hops).toBe("cloudflare_tunnel");
    });

    it("honors upstream Nginx geo-IP tagging when X-Origin-Type is host", () => {
      const result = detectRequestOrigin(
        {
          "x-origin-type": "host",
          "x-real-ip": "127.0.0.1"
        },
        "127.0.0.1"
      );

      expect(result.origin).toBe("host");
      expect(result.isHost).toBe(true);
      expect(result.hops).toBe("direct_loopback");
    });

    it("honors upstream Nginx geo-IP tagging when X-Origin-Type is remote", () => {
      const result = detectRequestOrigin(
        {
          "x-origin-type": "remote",
          "x-real-ip": "203.0.113.88"
        },
        "127.0.0.1"
      );

      expect(result.origin).toBe("remote");
      expect(result.isHost).toBe(false);
      expect(result.hops).toBe("reverse_proxy");
      expect(result.clientIp).toBe("203.0.113.88");
    });

    it("detects remote client IP via non-loopback X-Forwarded-For chain", () => {
      const result = detectRequestOrigin(
        { "x-forwarded-for": "203.0.113.50, 10.0.0.1, 127.0.0.1" },
        "127.0.0.1"
      );

      expect(result.origin).toBe("remote");
      expect(result.isHost).toBe(false);
      expect(result.hops).toBe("reverse_proxy");
      expect(result.clientIp).toBe("203.0.113.50");
    });

    it("detects remote client IP via non-loopback X-Real-IP", () => {
      const result = detectRequestOrigin(
        { "x-real-ip": "198.51.100.99" },
        "127.0.0.1"
      );

      expect(result.origin).toBe("remote");
      expect(result.hops).toBe("reverse_proxy");
      expect(result.clientIp).toBe("198.51.100.99");
    });

    it("classifies non-loopback socket address as remote_network", () => {
      const result = detectRequestOrigin({}, "192.168.1.100");

      expect(result.origin).toBe("remote");
      expect(result.isHost).toBe(false);
      expect(result.hops).toBe("remote_network");
      expect(result.clientIp).toBe("192.168.1.100");
    });
  });

  describe("Effectful Shell: Fast-Path Headers & Cloudflare Bypass in Gateway", () => {
    const primarySecret = "e".repeat(64);
    const validCfClientId = "test-client-id.access";
    const validCfClientSecret = "test-client-secret-1234567890";

    function buildTestApp(cfAccessBypassLocalHost: boolean) {
      const config = loadConfig({
        NODE_ENV: "test",
        PORT: "8765",
        HOST: "127.0.0.1",
        LLM_API_SECRET: primarySecret,
        CF_ACCESS_ENABLED: "true",
        CF_ACCESS_CLIENT_ID: validCfClientId,
        CF_ACCESS_CLIENT_SECRET: validCfClientSecret,
        CF_ACCESS_BYPASS_LOCAL_HOST: cfAccessBypassLocalHost ? "true" : "false"
      });

      const fakeClient = new FakeInferenceClient();
      const deps: AppDependencies = {
        config,
        authenticator: new BearerTokenAuthenticator([
          { keyId: "owner-1", secret: primarySecret, role: "owner" }
        ]),
        accessValidator: new CloudflareAccessValidator({
          enabled: true,
          serviceTokens: [
            { clientId: validCfClientId, clientSecret: validCfClientSecret }
          ]
        }),
        inferenceClient: fakeClient,
        quotaRepository: new FakeQuotaRepository(),
        admissionController: new FakeAdmissionController(),
        imageProcessor: new FakeImageProcessor(),
        clock: new FakeClock(),
        metricsRecorder: new FakeMetricsRecorder()
      };

      return { app: createApp(deps), fakeClient };
    }

    it("decorates all responses with fast-path origin headers", async () => {
      const { app } = buildTestApp(true);

      const res = await app.inject({
        method: "GET",
        url: "/health"
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers["x-edgeinference-origin"]).toBe("host");
      expect(res.headers["x-edgeinference-hops"]).toBe("direct_loopback");
      expect(res.headers["x-edgeinference-direct"]).toBe("true");

      const body = JSON.parse(res.payload);
      expect(body.origin).toBe("host");
      expect(body.hops).toBe("direct_loopback");
      expect(body.is_host).toBe(true);
    });

    it("tags remote origin headers when Cloudflare headers are present", async () => {
      const { app } = buildTestApp(true);

      const res = await app.inject({
        method: "GET",
        url: "/health",
        headers: {
          "cf-connecting-ip": "203.0.113.12",
          "cf-ray": "8e37a24c5b1d-ORD"
        }
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers["x-edgeinference-origin"]).toBe("remote");
      expect(res.headers["x-edgeinference-hops"]).toBe("cloudflare_tunnel");
      expect(res.headers["x-edgeinference-direct"]).toBe("false");

      const body = JSON.parse(res.payload);
      expect(body.origin).toBe("remote");
      expect(body.hops).toBe("cloudflare_tunnel");
      expect(body.is_host).toBe(false);
    });

    it("allows local host requests to bypass CF Access validation when CF_ACCESS_BYPASS_LOCAL_HOST=true", async () => {
      const { app, fakeClient } = buildTestApp(true);

      // Local host request: no CF Access credentials provided, only valid API secret
      const res = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: {
          "authorization": `Bearer ${hashSecretSha256(primarySecret)}`
        },
        payload: {
          messages: [{ role: "user", content: "Direct host request without CF hops" }]
        }
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers["x-edgeinference-origin"]).toBe("host");
      expect(res.headers["x-edgeinference-hops"]).toBe("direct_loopback");
      expect(res.headers["x-edgeinference-direct"]).toBe("true");
      expect(fakeClient.generateCallCount).toBe(1);
    });

    it("still strictly enforces CF Access validation for remote internet requests even when bypass is enabled", async () => {
      const { app, fakeClient } = buildTestApp(true);

      // Remote request via Cloudflare Tunnel: missing CF Access credentials
      const res = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: {
          "cf-connecting-ip": "198.51.100.77",
          "cf-ray": "8e37a24c5b1d-ORD",
          "authorization": `Bearer ${hashSecretSha256(primarySecret)}`
        },
        payload: {
          messages: [{ role: "user", content: "Remote internet request" }]
        }
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.message).toMatch(/cloudflare access/i);
      expect(fakeClient.generateCallCount).toBe(0);
    });

    it("permits remote internet requests when valid CF Access credentials are provided", async () => {
      const { app, fakeClient } = buildTestApp(true);

      const res = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: {
          "cf-connecting-ip": "198.51.100.77",
          "cf-ray": "8e37a24c5b1d-ORD",
          "cf-access-client-id": validCfClientId,
          "cf-access-client-secret": validCfClientSecret,
          "authorization": `Bearer ${hashSecretSha256(primarySecret)}`
        },
        payload: {
          messages: [{ role: "user", content: "Remote internet request with valid tokens" }]
        }
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers["x-edgeinference-origin"]).toBe("remote");
      expect(res.headers["x-edgeinference-hops"]).toBe("cloudflare_tunnel");
      expect(res.headers["x-edgeinference-direct"]).toBe("false");
      expect(fakeClient.generateCallCount).toBe(1);
    });
  });
});
