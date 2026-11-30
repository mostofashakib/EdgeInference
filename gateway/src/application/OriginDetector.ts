/**
 * OriginDetector: Station for classifying incoming request network origins.
 * Modeled after the McDonald's Speedee Service System (Pure Core, Effectful Shell):
 * 
 * - HOST: Originates directly on the host machine (loopback 127.0.0.1, ::1, or direct local socket)
 *   without traversing external internet WAN, Cloudflare edge, or intermediate tunnels.
 * - REMOTE: Originates from remote clients across the internet (traversing Cloudflare Tunnel,
 *   WAN edge proxies, or remote IP subnets).
 */

export type RequestOrigin = "host" | "remote";

export interface OriginDetectionResult {
  readonly origin: RequestOrigin;
  readonly isHost: boolean;
  readonly isRemote: boolean;
  readonly clientIp: string;
  readonly hops: "direct_loopback" | "cloudflare_tunnel" | "reverse_proxy" | "remote_network";
  readonly reason: string;
}

const LOOPBACK_IPS = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
  "localhost"
]);

function isLoopbackIp(ip?: string): boolean {
  if (!ip) return false;
  const clean = ip.trim().toLowerCase();
  return LOOPBACK_IPS.has(clean) || clean.startsWith("127.");
}

function extractFirstForwardedIp(xForwardedFor?: string): string | undefined {
  if (!xForwardedFor) return undefined;
  const first = xForwardedFor.split(",")[0]?.trim();
  return first || undefined;
}

function buildOriginResult(
  origin: RequestOrigin,
  clientIp: string,
  hops: OriginDetectionResult["hops"],
  reason: string
): OriginDetectionResult {
  return {
    origin,
    isHost: origin === "host",
    isRemote: origin === "remote",
    clientIp,
    hops,
    reason
  };
}

/**
 * Pure Core: Formats origin metadata for JSON discovery endpoints (/ and /health).
 */
export function formatOriginMetadata(originInfo?: OriginDetectionResult): {
  origin: RequestOrigin;
  hops: OriginDetectionResult["hops"];
  is_host: boolean;
} {
  return {
    origin: originInfo?.origin ?? "host",
    hops: originInfo?.hops ?? "direct_loopback",
    is_host: originInfo?.isHost ?? true
  };
}

/**
 * Pure Core: Evaluates network headers and socket addresses deterministically (0ms latency, zero I/O).
 */
export function detectRequestOrigin(
  headers: Record<string, string | string[] | undefined> = {},
  socketRemoteAddress?: string
): OriginDetectionResult {
  const getHeader = (name: string): string | undefined => {
    const val = headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()];
    if (Array.isArray(val)) return val[0]?.trim();
    return typeof val === "string" ? val.trim() : undefined;
  };

  const cfConnectingIp = getHeader("cf-connecting-ip");
  const cfRay = getHeader("cf-ray");
  const cfVisitor = getHeader("cf-visitor");
  const xOriginType = getHeader("x-origin-type")?.toLowerCase();
  const xRealIp = getHeader("x-real-ip");
  const firstForwardedIp = extractFirstForwardedIp(getHeader("x-forwarded-for"));

  // Indicator 1: Cloudflare Tunnel Edge Markers
  // If Cloudflare edge headers are present, the request arrived from the internet through Cloudflare Tunnel.
  if (cfConnectingIp || cfRay || cfVisitor) {
    const clientIp = cfConnectingIp || firstForwardedIp || "remote-cf";
    return buildOriginResult(
      "remote",
      clientIp,
      "cloudflare_tunnel",
      "Request traversed Cloudflare edge network and arrived via Cloudflare Tunnel."
    );
  }

  // Indicator 2: Explicit Nginx Geo-IP Origin Header (when running behind local Nginx proxy)
  if (xOriginType === "host") {
    return buildOriginResult(
      "host",
      xRealIp || socketRemoteAddress || "127.0.0.1",
      "direct_loopback",
      "Verified local loopback origin via upstream Nginx geo-IP tagging."
    );
  }

  if (xOriginType === "remote") {
    return buildOriginResult(
      "remote",
      xRealIp || firstForwardedIp || "unknown-remote",
      "reverse_proxy",
      "Tagged as remote internet origin by upstream reverse proxy."
    );
  }

  // Indicator 3: Forwarded IP Chain inspection
  if (firstForwardedIp && !isLoopbackIp(firstForwardedIp)) {
    return buildOriginResult(
      "remote",
      firstForwardedIp,
      "reverse_proxy",
      `X-Forwarded-For client IP ${firstForwardedIp} is non-loopback.`
    );
  }

  if (xRealIp && !isLoopbackIp(xRealIp)) {
    return buildOriginResult(
      "remote",
      xRealIp,
      "reverse_proxy",
      `X-Real-IP ${xRealIp} is non-loopback.`
    );
  }

  // Indicator 4: Direct Socket Remote Address (Loopback vs Remote)
  const effectiveIp = xRealIp || socketRemoteAddress;
  if (isLoopbackIp(effectiveIp)) {
    return buildOriginResult(
      "host",
      effectiveIp || "127.0.0.1",
      "direct_loopback",
      "Direct connection from local loopback address on the host machine."
    );
  }

  // Default: Non-loopback remote network connection
  return buildOriginResult(
    "remote",
    effectiveIp || "unknown",
    "remote_network",
    `Direct connection from external IP ${effectiveIp || "unknown"}.`
  );
}
