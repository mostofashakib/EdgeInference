import type { FastifyRequest, FastifyReply } from "fastify";
import type {
  AccessValidator,
  ApiKeyAuthenticator,
  Clock
} from "../../domain/interfaces/index.js";
import { UnauthorizedError } from "../../domain/errors/index.js";
import { detectRequestOrigin } from "../../application/OriginDetector.js";

const PUBLIC_EXEMPT_PATHS = new Set(["/", "/health", "/live"]);

export interface RequestSecurityGateDeps {
  readonly authenticator: ApiKeyAuthenticator;
  readonly accessValidator?: AccessValidator | undefined;
  readonly cfAccessBypassLocalHost: boolean;
  readonly clock: Clock;
}

/**
 * RequestSecurityGate: Fastify onRequest station that classifies network origin,
 * decorates fast-path telemetry headers, and enforces Cloudflare Access + API authentication.
 */
export function createRequestSecurityGate(deps: RequestSecurityGateDeps) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    // 1. Classify network origin & attach fast-path telemetry headers
    const originInfo = detectRequestOrigin(
      request.headers,
      request.socket.remoteAddress || request.ip
    );
    request.originInfo = originInfo;

    reply.header("X-EdgeInference-Origin", originInfo.origin);
    reply.header("X-EdgeInference-Hops", originInfo.hops);
    reply.header("X-EdgeInference-Direct", originInfo.isHost ? "true" : "false");

    // 2. Allow unauthenticated access to public status & health endpoints
    const pathname = request.url.split("?")[0] ?? "";
    if (PUBLIC_EXEMPT_PATHS.has(pathname)) {
      return;
    }

    // 3. Enforce Cloudflare Access edge validation (bypassing host loopback if configured)
    if (deps.accessValidator) {
      const bypassCfAccess = originInfo.isHost && deps.cfAccessBypassLocalHost;
      if (!bypassCfAccess) {
        const accessResult = deps.accessValidator.validate(request.headers);
        if (!accessResult.valid) {
          throw new UnauthorizedError(accessResult.reason || "Cloudflare Access authentication failed");
        }
      }
    }

    // 4. Enforce Gateway Cryptographic Authentication (HMAC-SHA256, Pre-hashed Token, or Bearer)
    const authResult = deps.authenticator.authenticate(request.headers.authorization, {
      headers: request.headers,
      method: request.method,
      url: request.url,
      now: deps.clock.now()
    });

    if (!authResult.authenticated) {
      throw new UnauthorizedError(authResult.reason || "Unauthorized");
    }

    request.authKeyId = authResult.keyId;
    request.authRole = authResult.role ?? (authResult.keyId.startsWith("owner") ? "owner" : "guest");
  };
}
