import { requestMeta } from "@/lib/events";
import { clientIp } from "@/lib/ratelimit";
import { getRuntime, isToken, listCases, ndjson, runCase } from "@/lib/runtime";
import { turnstileConfig, verifyTurnstile } from "@/lib/turnstile";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const token = req.headers.get("x-case-token");
  // the page calls this once on load with ?visit=1: that is the page view
  if (new URL(req.url).searchParams.get("visit") === "1") {
    const rt = getRuntime();
    rt.events.record({ action: "visit", ...requestMeta(req.headers, clientIp(req.headers, rt.trustProxy)) });
  }
  return Response.json({
    cases: isToken(token) ? listCases(token) : [],
    enabled: getRuntime().enabled,
    turnstileSiteKey: turnstileConfig()?.siteKey ?? null,
  });
}

export async function POST(req: Request) {
  const rt = getRuntime();
  if (!rt.enabled) return Response.json({ error: "The agent is not configured on this server." }, { status: 503 });
  const token = req.headers.get("x-case-token");
  if (!isToken(token)) return Response.json({ error: "Missing visitor token." }, { status: 400 });
  const body = (await req.json().catch(() => ({}))) as { inquiry?: unknown };
  const inquiry = typeof body.inquiry === "string" ? body.inquiry.trim() : "";
  if (inquiry.length < 10 || inquiry.length > 2000) {
    return Response.json({ error: "Write an inquiry between 10 and 2000 characters." }, { status: 400 });
  }
  const ts = turnstileConfig();
  if (
    ts &&
    !(await verifyTurnstile(ts, req.headers.get("cf-turnstile-response"), clientIp(req.headers, rt.trustProxy)))
  ) {
    return Response.json({ error: "Security check not passed yet. Wait a moment and try again." }, { status: 403 });
  }
  const limit = rt.limiter.check(clientIp(req.headers, rt.trustProxy));
  if (!limit.ok) {
    return Response.json(
      { error: limit.reason },
      { status: 429, headers: { "retry-after": String(limit.retryAfterS) } },
    );
  }
  const id = crypto.randomUUID().slice(0, 8);
  return ndjson((signal) =>
    runCase(id, { inquiry, owner: token }, signal, requestMeta(req.headers, clientIp(req.headers, rt.trustProxy))),
  );
}
