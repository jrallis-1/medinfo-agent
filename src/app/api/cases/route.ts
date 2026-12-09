import { clientIp } from "@/lib/ratelimit";
import { getRuntime, isToken, listCases, ndjson, runCase } from "@/lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const token = req.headers.get("x-case-token");
  return Response.json({ cases: isToken(token) ? listCases(token) : [], enabled: getRuntime().enabled });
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
  const limit = rt.limiter.check(clientIp(req.headers, rt.trustProxy));
  if (!limit.ok) {
    return Response.json(
      { error: limit.reason },
      { status: 429, headers: { "retry-after": String(limit.retryAfterS) } },
    );
  }
  const id = crypto.randomUUID().slice(0, 8);
  return ndjson((signal) => runCase(id, { inquiry, owner: token }, signal));
}
