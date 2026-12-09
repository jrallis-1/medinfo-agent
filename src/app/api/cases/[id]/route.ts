import { getCase, isToken } from "@/lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const token = req.headers.get("x-case-token");
  const c = isToken(token) ? await getCase(id, token) : null;
  return c ? Response.json(c) : Response.json({ error: "No such case." }, { status: 404 });
}
