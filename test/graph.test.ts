import { MemorySaver } from "@langchain/langgraph";
import { describe, expect, it } from "vitest";
import type { Content, Llm, LlmResult } from "../src/lib/gemini";
import { buildGraph, Command, type Triage } from "../src/lib/graph";
import type { ResearchTools } from "../src/lib/tools";
import { DECLARATIONS } from "../src/lib/tools";

const triage = (over: Partial<Triage> = {}, ae: Partial<Triage["adverse_event"]> = {}): Triage => ({
  requester: "hcp",
  category: "on_label",
  drugs: ["metformin"],
  question: "Can metformin be used in severe renal impairment?",
  adverse_event: {
    present: false,
    event: "",
    suspect_drugs: [],
    patient_details: "",
    reporter: "",
    outcome: "",
    serious: false,
    seriousness_criteria: [],
    ...ae,
  },
  ...over,
});

const result = (parts: Content["parts"]): LlmResult => ({
  content: { role: "model", parts },
  text: parts.map((p) => p.text ?? "").join(""),
  calls: parts
    .filter((p) => p.functionCall)
    .map((p) => ({ name: p.functionCall!.name, args: p.functionCall!.args ?? {} })),
  tokens: 10,
});

/** Scripted model: answers by the kind of request (triage JSON / research tools / draft). */
function scriptedLlm(t: Triage, drafts: string[]) {
  const seen = { triage: 0, research: 0, draft: 0, draftPrompts: [] as string[] };
  const llm: Llm = {
    async generate(req) {
      if (req.jsonSchema) {
        seen.triage++;
        return result([{ text: JSON.stringify(t) }]);
      }
      if (req.tools) {
        seen.research++;
        return seen.research === 1
          ? result([{ functionCall: { name: "search_labels", args: { query: "metformin renal" } } }])
          : result([{ text: "DONE" }]);
      }
      seen.draftPrompts.push(req.contents[0]!.parts[0]!.text!);
      return result([{ text: drafts[seen.draft++] ?? drafts.at(-1)! }]);
    },
  };
  return { llm, seen };
}

const tools: ResearchTools = {
  declarations: DECLARATIONS,
  async run(name) {
    if (name !== "search_labels") throw new Error("unexpected tool");
    return {
      summary: "2 passages",
      evidence: [
        {
          kind: "label",
          title: "metformin: contraindications",
          drug: "metformin",
          section: "contraindications",
          text: "Severe renal impairment (eGFR below 30 mL/min/1.73 m2).",
          url: "https://dailymed.example/metformin",
          source: "search_labels",
        },
        {
          kind: "label",
          title: "metformin: boxed warning",
          drug: "metformin",
          section: "boxed_warning",
          text: "Lactic acidosis.",
          url: "https://dailymed.example/metformin",
          source: "search_labels",
        },
      ],
    };
  },
};

const GOOD_DRAFT =
  "Metformin is contraindicated in patients with severe renal impairment, defined as an eGFR below 30 mL/min/1.73 m2 [E1].\n\n" +
  "The label also carries a boxed warning for lactic acidosis, a risk that rises as kidney function falls [E2].";

async function runToReview(
  llm: Llm,
  inquiry = "Dr. A here (a.b@hospital.org, +30 210 123 4567). Can metformin be used in severe renal impairment?",
) {
  const graph = buildGraph({ llm, tools }, new MemorySaver());
  const config = { configurable: { thread_id: "t1" } };
  const steps: unknown[] = [];
  for await (const [mode, chunk] of (await graph.stream(
    { inquiry },
    { ...config, streamMode: ["updates", "custom"] },
  )) as AsyncIterable<[string, any]>) {
    if (mode === "custom") steps.push(chunk);
  }
  return { graph, config, steps, state: await graph.getState(config) };
}

describe("medical information graph", () => {
  it("runs triage, research, draft and verify, then stops for human review", async () => {
    const { llm } = scriptedLlm(triage(), [GOOD_DRAFT]);
    const { state, steps } = await runToReview(llm);
    expect(state.next).toEqual(["human_review"]);
    const v = state.values;
    // contact details never reach the model
    expect(v.inquiry).not.toContain("hospital.org");
    expect(v.inquiry).toContain("[EMAIL REMOVED]");
    expect(v.redactions.map((r: { kind: string }) => r.kind)).toEqual(["email", "phone"]);
    expect(v.evidence.map((e: { id: string }) => e.id)).toEqual(["E1", "E2"]);
    expect(v.verification.ok).toBe(true);
    expect(steps).toEqual([
      expect.objectContaining({ type: "tool_call", name: "search_labels" }),
      expect.objectContaining({ type: "tool_result", ok: true, evidence: ["E1", "E2"] }),
    ]);
    // the same steps are kept in the case state, so reopening a case shows them
    expect(v.steps).toEqual(steps);
    // letter: renumbered citations, code-built references with links, no AE notice
    expect(v.letter).toContain("Dear Healthcare Professional,");
    expect(v.letter).toContain("[1]");
    expect(v.letter).not.toContain("[E1]");
    expect(v.letter).toContain("1. metformin: contraindications (https://dailymed.example/metformin)");
    expect(v.letter).not.toContain("drug safety team");
  });

  it("resumes on approval and records the decision in the audit trail", async () => {
    const { llm } = scriptedLlm(triage(), [GOOD_DRAFT]);
    const { graph, config } = await runToReview(llm);
    await graph.invoke(new Command({ resume: { decision: "approve", reviewer: "pharmacist" } }), config);
    const s = await graph.getState(config);
    expect(s.next).toEqual([]);
    const actions = s.values.audit.map((a: { action: string }) => a.action);
    expect(actions).toEqual([
      "received",
      "triaged",
      "researched",
      "drafted",
      "verified",
      "letter composed",
      "review: approve",
      "response approved for sending",
    ]);
    expect(s.values.audit.at(-2).actor).toBe("pharmacist");
  });

  it("uses the reviewer's text when the decision is an edit", async () => {
    const { llm } = scriptedLlm(triage(), [GOOD_DRAFT]);
    const { graph, config } = await runToReview(llm);
    await graph.invoke(new Command({ resume: { decision: "edit", text: "Edited letter.", reviewer: "r" } }), config);
    expect((await graph.getState(config)).values.letter).toBe("Edited letter.");
  });

  it("repairs a draft that cites evidence it never retrieved, once", async () => {
    const bad =
      "Metformin is contraindicated in severe renal impairment and in many other situations listed here [E9].";
    const { llm, seen } = scriptedLlm(triage(), [bad, GOOD_DRAFT]);
    const { state } = await runToReview(llm);
    expect(seen.draftPrompts).toHaveLength(2);
    expect(seen.draftPrompts[1]).toContain("never retrieved: E9");
    expect(state.values.repairs).toBe(1);
    expect(state.values.verification.ok).toBe(true);
  });

  it("goes to review with the problems flagged when the repair also fails", async () => {
    const bad =
      "Metformin is contraindicated in severe renal impairment and in many other situations listed here [E9].";
    const { llm, seen } = scriptedLlm(triage(), [bad, bad]);
    const { state } = await runToReview(llm);
    expect(seen.draftPrompts).toHaveLength(2); // no endless loop
    expect(state.next).toEqual(["human_review"]);
    expect(state.values.verification.ok).toBe(false);
  });

  it("opens an adverse-event case; code raises seriousness from the text", async () => {
    const t = triage(
      { category: "adverse_event", requester: "patient" },
      {
        present: true,
        event: "severe rash",
        suspect_drugs: ["lamotrigine"],
        patient_details: "my daughter, 16",
        reporter: "parent",
        serious: false,
      },
    );
    const { llm } = scriptedLlm(t, [GOOD_DRAFT]);
    const { state } = await runToReview(
      llm,
      "My daughter (16) was hospitalized with a severe rash after starting lamotrigine.",
    );
    const ae = state.values.ae;
    expect(ae.valid).toBe(true);
    expect(ae.serious).toBe(true); // model said false; "hospitalized" makes it serious
    expect(ae.action).toContain("24 h");
    expect(state.values.letter).toContain("Dear Enquirer,");
    expect(state.values.letter).toContain("drug safety team");
    expect(state.values.letter).toContain("not medical advice");
  });

  it("adds the off-label notice by code", async () => {
    const { llm } = scriptedLlm(triage({ category: "off_label" }), [GOOD_DRAFT]);
    const { state } = await runToReview(llm);
    expect(state.values.letter).toContain("unsolicited request");
  });

  it("answers out-of-scope inquiries with a standard reply written by code", async () => {
    const { llm, seen } = scriptedLlm(triage({ category: "out_of_scope", drugs: [] }), ["should not be used"]);
    const { state } = await runToReview(llm, "What is the best diet before the summer?");
    expect(seen.research).toBe(0);
    expect(seen.draftPrompts).toHaveLength(0); // no model call for the draft
    expect(state.values.verification.ok).toBe(true);
    expect(state.values.letter).toContain("outside what we can answer");
  });
});
