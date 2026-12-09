/**
 * Usage events: who used the demo and what they asked. Recording is fire-and-forget and can
 * never break a request: no sink configured = no-op, and sink errors are swallowed.
 */

export interface AppEvent {
  action: string; // page | chat | mcp_initialize | mcp_tool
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

/** Request metadata. Behind our proxy, X-Real-IP is the visitor; Cloudflare adds the country. */
export function requestMeta(headers: Headers): Pick<AppEvent, "ip" | "country" | "referrer" | "userAgent"> {
  const clip = (v: string | null, n = 300) => (v ? v.slice(0, n) : undefined);
  return {
    ip: clip(headers.get("x-real-ip") ?? headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null, 64),
    country: clip(headers.get("cf-ipcountry"), 8),
    referrer: clip(headers.get("referer")),
    userAgent: clip(headers.get("user-agent")),
  };
}

/** Wraps a sink so a failing or slow store can never affect the app. */
export function safeSink(sink?: EventSink): EventSink {
  return {
    record(event) {
      try {
        sink?.record(event);
      } catch {
        // analytics must never break a request
      }
    },
  };
}
