/**
 * Usage events: who used the demo and what they asked. Recording is fire-and-forget and can
 * never break a request: no sink configured = no-op, and sink errors are swallowed.
 * safeSink also validates and bounds what is stored, so a flood or a crafted header cannot
 * bloat the table or plant junk in the ip/country columns.
 */

export interface AppEvent {
  action: string; // visit | case | review
  question?: string;
  detail?: Record<string, unknown>;
  ms?: number;
  ok?: boolean;
  ip?: string;
  country?: string;
  referrer?: string;
  userAgent?: string;
}

export interface EventSink {
  record(event: AppEvent): void;
}

export type RequestMeta = Pick<AppEvent, "ip" | "country" | "referrer" | "userAgent">;

const IP_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:]{2,39})$/;
const COUNTRY_RE = /^[A-Z0-9]{2}$/;
const MAX_DETAIL = 2000;
const clip = (v: string | null | undefined, n = 300) => (v ? v.slice(0, n) : undefined);

/**
 * Request metadata. Pass `ip` = the client IP the rate limiter uses (it knows whether proxy
 * headers are trusted); without it, X-Real-IP from our proxy is used. Cloudflare adds the country.
 */
export function requestMeta(headers: Headers, ip?: string): RequestMeta {
  const raw = ip ?? headers.get("x-real-ip") ?? headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const country = headers.get("cf-ipcountry")?.toUpperCase();
  return {
    ip: raw && IP_RE.test(raw) ? raw : undefined,
    country: country && COUNTRY_RE.test(country) ? country : undefined,
    referrer: clip(headers.get("referer")),
    userAgent: clip(headers.get("user-agent")),
  };
}

/** Keeps a stored detail small: over 2 KB serialized, it is replaced by a truncated string. */
function boundDetail(detail?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!detail) return undefined;
  const json = JSON.stringify(detail);
  return json.length <= MAX_DETAIL ? detail : { truncated: json.slice(0, MAX_DETAIL) };
}

export interface SafeSinkOptions {
  /** global cap; events beyond it within the same second are dropped */
  perSecond?: number;
  /** page views count once per IP in this window */
  pageDedupeMs?: number;
  now?: () => number;
}

/** Wraps a sink so a failing, slow or flooded store can never affect the app or fill the disk. */
export function safeSink(sink?: EventSink, opts: SafeSinkOptions = {}): EventSink {
  const perSecond = opts.perSecond ?? 20;
  const dedupeMs = opts.pageDedupeMs ?? 30 * 60_000;
  const now = opts.now ?? Date.now;
  let second = 0;
  let count = 0;
  const seen = new Map<string, number>();
  return {
    record(event) {
      if (!sink) return;
      try {
        const t = now();
        if (event.action === "page" || event.action === "visit") {
          const key = `${event.action}|${event.ip ?? "?"}`;
          const last = seen.get(key);
          if (last !== undefined && t - last < dedupeMs) return;
          seen.set(key, t);
          if (seen.size > 10_000) {
            for (const [k, at] of seen) if (t - at >= dedupeMs) seen.delete(k);
            if (seen.size > 10_000) seen.clear();
          }
        }
        const s = Math.floor(t / 1000);
        if (s !== second) {
          second = s;
          count = 0;
        }
        if (++count > perSecond) return;
        sink.record({ ...event, question: event.question?.slice(0, 2000), detail: boundDetail(event.detail) });
      } catch {
        // analytics must never break a request
      }
    },
  };
}
