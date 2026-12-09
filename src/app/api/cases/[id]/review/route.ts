import { requestMeta } from "@/lib/events";
import type { ReviewDecision } from "@/lib/graph";
import { clientIp } from "@/lib/ratelimit";
import { getCase, getRuntime, isToken, ndjson, runCase } from "@/lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const token = req.headers.get("x-case-token");
  // only the visitor who created a case can review it
  const current = isToken(token) ? await getCase(id, token) : null;
  if (!current) return Response.json({ error: "No such case." }, { status: 404 });
  if (!current.waiting) return Response.json({ error: "This case is not waiting for review." }, { status: 409 });
  const body = (await req.json().catch(() => ({}))) as Partial<ReviewDecision>;
  if (!body.decision || !["approve", "edit", "reject"].includes(body.decision)) {
    return Response.json({ error: "decision must be approve, edit or reject" }, { status: 400 });
  }
  if (body.decision === "edit" && !body.text?.trim()) {
    return Response.json({ error: "An edit needs the edited letter text." }, { status: 400 });
  }
  const decision: ReviewDecision = {
    decision: body.decision,
    text: body.text?.slice(0, 20_000),
    note: body.note?.slice(0, 500),
    reviewer: "demo reviewer",
  };
  return ndjson((signal) =>
    runCase(id, decision, signal, requestMeta(req.headers, clientIp(req.headers, getRuntime().trustProxy))),
  );
}
