/**
 * In-memory limits for a single-instance public demo: a sliding window per client IP plus a
 * global daily cap (the LLM bill is what needs protecting). State resets on restart, which is
 * fine for a demo; a multi-instance deployment would move this to Redis or the proxy.
 */

export interface LimitConfig {
  perIp: number;
  windowMs: number;
  dailyCap: number;
}

export type LimitResult = { ok: true; remaining: number } | { ok: false; reason: string; retryAfterS: number };

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private day = "";
  private dayCount = 0;

  constructor(
    private readonly cfg: LimitConfig,
    private readonly now: () => number = Date.now,
  ) {}

  check(ip: string): LimitResult {
    const t = this.now();
    const today = new Date(t).toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.dayCount = 0;
    }
    if (this.dayCount >= this.cfg.dailyCap) {
      const midnight = Date.parse(`${today}T00:00:00Z`) + 86_400_000;
      return {
        ok: false,
        reason: "The demo's daily limit is reached. Try again tomorrow.",
        retryAfterS: Math.ceil((midnight - t) / 1000),
      };
    }
    const recent = (this.hits.get(ip) ?? []).filter((ts) => ts > t - this.cfg.windowMs);
    if (recent.length >= this.cfg.perIp) {
      const retry = Math.ceil((recent[0]! + this.cfg.windowMs - t) / 1000);
      return { ok: false, reason: `Too many requests. Try again in ${retry} s.`, retryAfterS: retry };
    }
    recent.push(t);
    this.hits.set(ip, recent);
    this.dayCount++;
    if (this.hits.size > 10_000) this.prune(t);
    return { ok: true, remaining: this.cfg.perIp - recent.length };
  }

  private prune(t: number): void {
    for (const [ip, ts] of this.hits) if (!ts.some((x) => x > t - this.cfg.windowMs)) this.hits.delete(ip);
  }
}

/**
 * Client IP behind a reverse proxy. Headers our own nginx sets (X-Real-IP, then a single-value
 * X-Forwarded-For) win over CF-Connecting-IP, which a client reaching the origin directly could
 * send itself. The origin must also accept traffic only from the CDN.
 */
export function clientIp(headers: Headers, trustProxy: boolean): string {
  if (!trustProxy) return "direct";
  return (
    headers.get("x-real-ip") ??
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    headers.get("cf-connecting-ip") ??
    "unknown"
  );
}
