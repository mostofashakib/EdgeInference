const UNITS_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/** Reads an Ollama keep-alive duration ("30m", "1h30m", or bare seconds). Negative means forever. */
export function keepAliveToMs(value: string): number {
  const trimmed = value.trim();
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed) < 0 ? -1 : Number(trimmed) * 1000;
  const parts = [...trimmed.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)];
  const negative = trimmed.startsWith("-");
  if (parts.length === 0 || parts.map((part) => part[0]).join("") !== trimmed.replace(/^-/, "")) {
    throw new Error(`OLLAMA_KEEP_ALIVE_HEAVY must be an Ollama duration such as 30m, 1h30m or 3600, got "${value}"`);
  }
  return negative ? -1 : parts.reduce((total, [, amount, unit]) => total + Number(amount) * UNITS_MS[unit!]!, 0);
}
