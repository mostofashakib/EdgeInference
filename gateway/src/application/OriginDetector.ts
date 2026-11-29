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
  const xForwardedFor = getHeader("x-forwarded-for");

  // Indicator 1: Cloudflare Tunnel Edge Markers
  // If Cloudflare edge headers are present, the request arrived from the internet through Cloudflare Tunnel.
  if (cfConnectingIp || cfRay || cfVisitor) {
    const clientIp = cfConnectingIp || (xForwardedFor ? xForwardedFor.split(",")[0]?.trim() : "") || "remote-cf";
    return {
      origin: "remote",
      isHost: false,
      isRemote: true,
      clientIp,
      hops: "cloudflare_tunnel",
      reason: "Request traversed Cloudflare edge network and arrived via Cloudflare Tunnel."
    };
  }

  // Indicator 2: Explicit Nginx Geo-IP Origin Header (when running behind local Nginx proxy)
  if (xOriginType === "host") {
    return {
      origin: "host",
      isHost: true,
      isRemote: false,
      clientIp: xRealIp || socketRemoteAddress || "127.0.0.1",
      hops: "direct_loopback",
      reason: "Verified local loopback origin via upstream Nginx geo-IP tagging."
    };
  }

  if (xOriginType === "remote") {
    return {
      origin: "remote",
      isHost: false,
      isRemote: true,
      clientIp: xRealIp || (xForwardedFor ? xForwardedFor.split(",")[0]?.trim() : "") || "unknown-remote",
      hops: "reverse_proxy",
      reason: "Tagged as remote internet origin by upstream reverse proxy."
    };
  }

  // Indicator 3: Forwarded IP Chain inspection
  if (xForwardedFor) {
    const firstClientIp = xForwardedFor.split(",")[0]?.trim();
    if (firstClientIp && !isLoopbackIp(firstClientIp)) {
      return {
        origin: "remote",
        isHost: false,
        isRemote: true,
        clientIp: firstClientIp,
        hops: "reverse_proxy",
        reason: `X-Forwarded-For client IP ${firstClientIp} is non-loopback.`
      };
    }
  }

  if (xRealIp && !isLoopbackIp(xRealIp)) {
    return {
      origin: "remote",
      isHost: false,
      isRemote: true,
      clientIp: xRealIp,
      hops: "reverse_proxy",
      reason: `X-Real-IP ${xRealIp} is non-loopback.`
    };
  }

  // Indicator 4: Direct Socket Remote Address (Loopback vs Remote)
  const effectiveIp = xRealIp || socketRemoteAddress;
  if (isLoopbackIp(effectiveIp)) {
    return {
      origin: "host",
      isHost: true,
      isRemote: false,
      clientIp: effectiveIp || "127.0.0.1",
      hops: "direct_loopback",
      reason: "Direct connection from local loopback address on the host machine."
    };
  }

  // Default: Non-loopback remote network connection
  return {
    origin: "remote",
    isHost: false,
    isRemote: true,
    clientIp: effectiveIp || "unknown",
    hops: "remote_network",
    reason: `Direct connection from external IP ${effectiveIp || "unknown"}.`
  };
}
