import { clientIp } from "@/lib/ratelimit";
import { getRuntime, ndjson, runCase } from "@/lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const cases = [...getRuntime().cases.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
  return Response.json({ cases, enabled: getRuntime().enabled });
}

export async function POST(req: Request) {
  const rt = getRuntime();
  if (!rt.enabled) return Response.json({ error: "The agent is not configured on this server." }, { status: 503 });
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
  return ndjson(runCase(id, { inquiry }));
}
