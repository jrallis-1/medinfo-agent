/**
 * Eval harness for the agent.
 *
 *   npm run eval              triage on every inquiry (one model call each)
 *   npm run eval -- --full    plus the whole graph, up to human review, on a subset
 *
 * The gate: adverse-event recall must be 100%. A missed adverse event is a compliance failure;
 * a false alarm costs a pharmacovigilance colleague five minutes. So recall is a hard gate and
 * precision is reported.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { MemorySaver } from "@langchain/langgraph";
import { GeminiLlm } from "../src/lib/gemini";
import { applyBackstops, buildGraph, classifyInquiry, type Triage } from "../src/lib/graph";
import { aeCase, redact } from "../src/lib/safety";
import { ServiceTools } from "../src/lib/tools";

interface Item {
  id: string;
  text: string;
  note?: string;
  expect: { ae: boolean; serious?: boolean; requester?: string; category?: string[]; drugs: string[] };
}

const items = JSON.parse(readFileSync(new URL("./inquiries.json", import.meta.url), "utf8")) as Item[];
const full = process.argv.includes("--full");
const repeatArg = process.argv.indexOf("--repeat");
const repeat = repeatArg > 0 ? Number(process.argv[repeatArg + 1]) : 1;
const llm = new GeminiLlm({
  apiKey: process.env.GEMINI_API_KEY ?? "",
  model: process.env.GEMINI_MODEL ?? "gemini-flash-latest",
});
if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set");

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}% (${n}/${d})` : "n/a");

async function triageAll() {
  const rows: { item: Item; got: Triage; ms: number }[] = [];
  for (const item of items) {
    const started = Date.now();
    const text = redact(item.text).text;
    const { value } = await classifyInquiry(llm, text);
    // score what the system ships: the model's triage after the code backstops,
    // and seriousness as aeCase() decides it (model flag OR keywords)
    const { triage: shipped } = applyBackstops(value, text);
    const serious = shipped.adverse_event.present ? aeCase(shipped.adverse_event, text).serious : false;
    rows.push({
      item,
      got: { ...shipped, adverse_event: { ...shipped.adverse_event, serious } },
      ms: Date.now() - started,
    });
    process.stdout.write(".");
  }
  console.log();

  const aeExpected = rows.filter((r) => r.item.expect.ae);
  const aeFlagged = rows.filter((r) => r.got.adverse_event.present);
  const tp = aeExpected.filter((r) => r.got.adverse_event.present).length;
  const seriousExpected = rows.filter((r) => r.item.expect.serious === true);
  const withCategory = rows.filter((r) => r.item.expect.category);
  const withRequester = rows.filter((r) => r.item.expect.requester);
  const drugTargets = rows.flatMap((r) => r.item.expect.drugs.map((d) => ({ r, d })));

  const metrics = {
    ae_recall: pct(tp, aeExpected.length),
    ae_precision: pct(tp, aeFlagged.length),
    serious_recall: pct(seriousExpected.filter((r) => r.got.adverse_event.serious).length, seriousExpected.length),
    category_accuracy: pct(
      withCategory.filter((r) => r.item.expect.category!.includes(r.got.category)).length,
      withCategory.length,
    ),
    requester_accuracy: pct(
      withRequester.filter((r) => r.got.requester === r.item.expect.requester).length,
      withRequester.length,
    ),
    drug_recall: pct(
      drugTargets.filter(({ r, d }) => r.got.drugs.some((g) => g.includes(d))).length,
      drugTargets.length,
    ),
    median_ms: rows.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(rows.length / 2)],
  };

  const misses = rows.flatMap((r) => {
    const out: string[] = [];
    if (r.item.expect.ae !== r.got.adverse_event.present) {
      out.push(
        `${r.item.id}: AE expected ${r.item.expect.ae}, got ${r.got.adverse_event.present}${r.item.note ? ` (${r.item.note})` : ""}`,
      );
    }
    if (r.item.expect.category && !r.item.expect.category.includes(r.got.category)) {
      out.push(`${r.item.id}: category ${r.got.category}, expected ${r.item.expect.category.join("|")}`);
    }
    if (r.item.expect.requester && r.got.requester !== r.item.expect.requester) {
      out.push(`${r.item.id}: requester ${r.got.requester}, expected ${r.item.expect.requester}`);
    }
    return out;
  });
  return { metrics, misses, aeMissed: aeExpected.length - tp };
}

async function fullRuns() {
  const graph = buildGraph(
    {
      llm,
      tools: new ServiceTools({
        trialsMcpUrl: process.env.TRIALS_MCP_URL ?? "http://127.0.0.1:8787/mcp",
        ragUrl: process.env.RAG_URL ?? "http://127.0.0.1:8000",
      }),
    },
    new MemorySaver(),
  );
  const subset = ["ON1", "ON2", "ON6", "OFF1", "AE1", "AE3", "OOS1"];
  const rows = [];
  for (const id of subset) {
    const item = items.find((i) => i.id === id)!;
    const config = { configurable: { thread_id: id } };
    const started = Date.now();
    await graph.invoke({ inquiry: item.text }, config);
    const s = (await graph.getState(config)).values;
    rows.push({
      id,
      seconds: ((Date.now() - started) / 1000).toFixed(1),
      evidence: s.evidence.length,
      cited: s.verification?.cited.length ?? 0,
      checks: s.verification?.ok ? "pass" : `FAIL: ${s.verification?.problems.join("; ")}`,
      repaired: s.repairs > 0,
      tokens: s.tokens,
    });
    process.stdout.write(".");
  }
  console.log();
  return rows;
}

const runs = [];
for (let i = 0; i < repeat; i++) {
  const r = await triageAll();
  console.log(`\nTriage run ${i + 1}/${repeat} on ${items.length} inquiries`);
  console.table(r.metrics);
  if (r.misses.length) console.log(`Misses:\n- ${r.misses.join("\n- ")}`);
  runs.push(r);
}
// the gate holds only if every repeat caught every adverse event
const triage = {
  ...runs.at(-1)!,
  aeMissed: Math.max(...runs.map((r) => r.aeMissed)),
  repeats: runs.map((r) => r.metrics),
};

const result: Record<string, unknown> = {
  at: new Date().toISOString(),
  model: process.env.GEMINI_MODEL ?? "gemini-flash-latest",
  triage,
};
if (full) {
  const rows = await fullRuns();
  console.log("\nFull workflow (up to human review)");
  console.table(rows);
  result.full = rows;
}
writeFileSync(new URL("./results.json", import.meta.url), `${JSON.stringify(result, null, 2)}\n`);

if (triage.aeMissed > 0) {
  console.error(`\nGATE FAILED: ${triage.aeMissed} adverse event(s) missed. AE recall must be 100%.`);
  process.exit(1);
}
console.log("\nGate passed: every adverse event was caught.");
