/**
 * Server-side runtime: one compiled graph, an in-memory case index and the demo limits.
 * Kept on globalThis so Next.js dev reloads do not drop running cases.
 * (Single instance by design; a multi-instance deployment would use the Postgres checkpointer.)
 */

import { GeminiLlm, type Llm } from "./gemini";
import { buildGraph, type CaseGraph, type CaseState, Command, type ReviewDecision, type StepEvent } from "./graph";
import { RateLimiter } from "./ratelimit";
import { type ResearchTools, ServiceTools } from "./tools";

export interface CaseSummary {
  id: string;
  createdAt: string;
  preview: string;
  status: "running" | "awaiting_review" | "approved" | "edited" | "rejected" | "failed";
  category?: string;
  ae?: boolean;
  serious?: boolean;
}

export type CaseEvent =
  | { type: "node"; node: string; data: Record<string, unknown> }
  | { type: "step"; step: StepEvent }
  | { type: "state"; state: CaseState; waiting: boolean; summary: CaseSummary }
  | { type: "error"; message: string }
  | { type: "ping" };

interface Runtime {
  graph: CaseGraph;
  cases: Map<string, CaseSummary>;
  limiter: RateLimiter;
  trustProxy: boolean;
  enabled: boolean;
}

const g = globalThis as unknown as { __medinfo?: Runtime };

export function configure(deps: { llm: Llm; tools: ResearchTools }, opts: Partial<Runtime> = {}): Runtime {
  g.__medinfo = {
    graph: buildGraph(deps),
    cases: new Map(),
    limiter: new RateLimiter({ perIp: 10, windowMs: 3_600_000, dailyCap: 100 }),
    trustProxy: false,
    enabled: true,
    ...opts,
  };
  return g.__medinfo;
}

export function getRuntime(): Runtime {
  if (g.__medinfo) return g.__medinfo;
  const env = process.env;
  const n = (k: string, d: number) => (env[k] ? Number(env[k]) : d);
  const llm = new GeminiLlm({ apiKey: env.GEMINI_API_KEY ?? "", model: env.GEMINI_MODEL ?? "gemini-flash-latest" });
  const tools = new ServiceTools({
    trialsMcpUrl: env.TRIALS_MCP_URL ?? "http://127.0.0.1:8787/mcp",
    ragUrl: env.RAG_URL ?? "http://127.0.0.1:8000",
  });
  return configure(
    { llm, tools },
    {
      enabled: Boolean(env.GEMINI_API_KEY),
      trustProxy: env.TRUST_PROXY === "1",
      limiter: new RateLimiter({
        perIp: n("CASES_PER_IP_PER_HOUR", 10),
        windowMs: 3_600_000,
        dailyCap: n("CASES_DAILY_CAP", 100),
      }),
    },
  );
}

function summarize(id: string, s: CaseState, waiting: boolean, prev?: CaseSummary): CaseSummary {
  const decision = s.review?.decision;
  return {
    id,
    createdAt: prev?.createdAt ?? new Date().toISOString(),
    preview: s.inquiry.slice(0, 120),
    status:
      decision === "approve"
        ? "approved"
        : decision === "edit"
          ? "edited"
          : decision === "reject"
            ? "rejected"
            : waiting
              ? "awaiting_review"
              : "running",
    category: s.triage?.category,
    ae: Boolean(s.ae),
    serious: s.ae?.serious,
  };
}

/** Runs (or resumes) a case and yields events for the UI. */
export async function* runCase(id: string, input: { inquiry: string } | ReviewDecision): AsyncGenerator<CaseEvent> {
  const rt = getRuntime();
  const config = { configurable: { thread_id: id }, streamMode: ["updates", "custom"] as ("updates" | "custom")[] };
  const graphInput = ("inquiry" in input ? { inquiry: input.inquiry } : new Command({ resume: input })) as Parameters<
    CaseGraph["stream"]
  >[0];
  if ("inquiry" in input) {
    rt.cases.set(id, {
      id,
      createdAt: new Date().toISOString(),
      preview: input.inquiry.slice(0, 120),
      status: "running",
    });
  }
  try {
    const stream = await rt.graph.stream(graphInput, config);
    for await (const [mode, chunk] of stream as AsyncIterable<[string, any]>) {
      if (mode === "custom") {
        yield { type: "step", step: chunk as StepEvent };
      } else {
        for (const [node, data] of Object.entries(chunk as Record<string, unknown>)) {
          if (node === "__interrupt__") continue;
          yield { type: "node", node, data: (data ?? {}) as Record<string, unknown> };
        }
      }
    }
    const snapshot = await rt.graph.getState({ configurable: { thread_id: id } });
    const waiting = snapshot.next.includes("human_review");
    const summary = summarize(id, snapshot.values as CaseState, waiting, rt.cases.get(id));
    rt.cases.set(id, summary);
    yield { type: "state", state: snapshot.values as CaseState, waiting, summary };
  } catch (err) {
    const prev = rt.cases.get(id);
    if (prev) rt.cases.set(id, { ...prev, status: "failed" });
    yield { type: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

export async function getCase(id: string): Promise<{ state: CaseState; waiting: boolean } | null> {
  const rt = getRuntime();
  if (!rt.cases.has(id)) return null;
  const snapshot = await rt.graph.getState({ configurable: { thread_id: id } });
  return { state: snapshot.values as CaseState, waiting: snapshot.next.includes("human_review") };
}

/** NDJSON response with a heartbeat (proxies such as Cloudflare cut silent requests at 100 s). */
export function ndjson(events: AsyncGenerator<CaseEvent>, heartbeatMs = 15_000): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (e: CaseEvent) => controller.enqueue(encoder.encode(`${JSON.stringify(e)}\n`));
      const timer = setInterval(() => send({ type: "ping" }), heartbeatMs);
      try {
        for await (const e of events) send(e);
      } finally {
        clearInterval(timer);
        controller.close();
      }
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}
