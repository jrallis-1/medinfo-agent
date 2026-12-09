/**
 * The medical-information workflow as a LangGraph state graph.
 *
 *   intake ─▶ classify ─┬─▶ ae_intake ─┐
 *                     └──────────────┴─▶ research ─▶ write_draft ─▶ check_draft ─┬─▶ compose ─▶ human_review ─▶ finalize
 *                                                       ▲             │   (interrupt: a human decides)
 *                                                       └── 1 repair ─┘
 *
 * The model does three narrow jobs (triage extraction, a bounded research loop, the draft).
 * Code does everything that must be right every time: redaction, adverse-event intake and
 * deadlines, citation checks, disclaimers, references and links, and the audit trail.
 */
import {
  Annotation,
  Command,
  END,
  interrupt,
  type LangGraphRunnableConfig,
  MemorySaver,
  START,
  StateGraph,
} from "@langchain/langgraph";
import { z } from "zod";
import { type Content, generateJson, type Llm } from "./gemini";
import { composeLetter, offLabelNotice } from "./letter";
import { AE_TERMS, type AeCase, aeCase, type Redaction, redact, type Verification, verifyDraft } from "./safety";
import type { Evidence, ResearchTools } from "./tools";

export const OUT_OF_SCOPE_REPLY =
  "Medical Information answers questions about our medicines: their approved uses, dosing, safety and " +
  "interactions. Your question is outside what we can answer. For general health, diet or lifestyle advice, " +
  "please speak with your doctor or pharmacist.";

// ----- schemas the model must fill --------------------------------------------------------------

export const TriageSchema = z.object({
  requester: z.enum(["hcp", "patient", "unknown"]),
  category: z.enum(["on_label", "off_label", "adverse_event", "product_quality", "out_of_scope"]),
  drugs: z.array(z.string()),
  question: z.string(),
  adverse_event: z.object({
    present: z.boolean(),
    event: z.string(),
    suspect_drugs: z.array(z.string()),
    patient_details: z.string(),
    reporter: z.string(),
    outcome: z.string(),
    serious: z.boolean(),
    seriousness_criteria: z.array(z.string()),
  }),
});
export type Triage = z.infer<typeof TriageSchema>;

const TRIAGE_JSON_SCHEMA = z.toJSONSchema(TriageSchema);

const TRIAGE_SYSTEM = `You triage inquiries sent to a pharmaceutical company's Medical Information service.
Extract facts only; do not answer the question.
- requester: "hcp" if the writer is a healthcare professional (doctor, pharmacist, nurse), "patient" if a patient or caregiver.
- category: "off_label" if the question is about a use, population or dose outside the drug's approved indication; "adverse_event" if the main point is a reported side effect; "out_of_scope" if it is not about a medicine.
- drugs: generic names, lowercase.
- question: the medical question in one neutral sentence.
- adverse_event.present: true whenever ANY person is described as having experienced a possible side effect, even if the main question is something else. When unsure, true.
- patient_details: age/sex/initials if given, else "". reporter: who is writing, else "".
- serious: death, life-threatening, hospitalisation, disability, birth defect, or other medically important event.`;

/**
 * Code backstop after the model's triage: if the text describes something that happened after
 * taking a medicine and the model did not flag an adverse event, flag one (raise-only).
 */
export function applyBackstops(t: Triage, inquiry: string): { triage: Triage; raised?: string } {
  if (t.adverse_event.present) return { triage: t };
  const hit = inquiry.match(AE_TERMS)?.[0];
  if (!hit) return { triage: t };
  return {
    raised: `"${hit}"`,
    triage: {
      ...t,
      adverse_event: {
        ...t.adverse_event,
        present: true,
        event: t.adverse_event.event || "possible adverse event (flagged by keyword check; needs follow-up)",
        suspect_drugs: t.adverse_event.suspect_drugs.length ? t.adverse_event.suspect_drugs : t.drugs,
      },
    },
  };
}

/** Triage on its own (also used by the eval harness). Expects already-redacted text. */
export function classifyInquiry(llm: Llm, inquiry: string) {
  return generateJson(llm, TRIAGE_SYSTEM, inquiry, TRIAGE_JSON_SCHEMA, (v) => TriageSchema.parse(v));
}

// ----- state -------------------------------------------------------------------------------------

export interface ReviewDecision {
  decision: "approve" | "edit" | "reject";
  text?: string;
  note?: string;
  reviewer: string;
}

export interface AuditEntry {
  at: string;
  actor: string;
  action: string;
  detail?: string;
}

const State = Annotation.Root({
  inquiry: Annotation<string>,
  redactions: Annotation<Redaction[]>({ reducer: (_, b) => b, default: () => [] }),
  triage: Annotation<Triage | null>({ reducer: (_, b) => b, default: () => null }),
  ae: Annotation<AeCase | null>({ reducer: (_, b) => b, default: () => null }),
  evidence: Annotation<Evidence[]>({ reducer: (_, b) => b, default: () => [] }),
  steps: Annotation<StepEvent[]>({ reducer: (_, b) => b, default: () => [] }),
  draft: Annotation<string>({ reducer: (_, b) => b, default: () => "" }),
  verification: Annotation<Verification | null>({ reducer: (_, b) => b, default: () => null }),
  repairs: Annotation<number>({ reducer: (_, b) => b, default: () => 0 }),
  letter: Annotation<string>({ reducer: (_, b) => b, default: () => "" }),
  review: Annotation<ReviewDecision | null>({ reducer: (_, b) => b, default: () => null }),
  audit: Annotation<AuditEntry[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }),
  tokens: Annotation<number>({ reducer: (a, b) => a + b, default: () => 0 }),
});
export type CaseState = typeof State.State;

export type StepEvent =
  | { type: "tool_call"; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; name: string; ok: boolean; summary: string; ms: number; evidence: string[] };

const now = () => new Date().toISOString();
const log = (action: string, detail?: string, actor = "system"): AuditEntry => ({ at: now(), actor, action, detail });

// ----- graph -------------------------------------------------------------------------------------

export interface GraphDeps {
  llm: Llm;
  tools: ResearchTools;
  maxResearchSteps?: number;
}

export function buildGraph(deps: GraphDeps, checkpointer = new MemorySaver()) {
  const maxSteps = deps.maxResearchSteps ?? 4;

  async function intake(s: CaseState) {
    const { text, redactions } = redact(s.inquiry);
    return {
      inquiry: text,
      redactions,
      audit: [log("received", redactions.length ? `redacted ${redactions.map((r) => r.kind).join(", ")}` : undefined)],
    };
  }

  async function triage(s: CaseState) {
    const { value, tokens } = await classifyInquiry(deps.llm, s.inquiry);
    const { triage: checked, raised } = applyBackstops(value, s.inquiry);
    return {
      triage: checked,
      tokens,
      audit: [
        log("triaged", `${checked.category}, requester ${checked.requester}`),
        ...(raised ? [log("adverse event raised by keyword check", raised)] : []),
      ],
    };
  }

  async function aeIntake(s: CaseState) {
    const ae = aeCase(s.triage!.adverse_event, s.inquiry);
    return { ae, audit: [log("adverse event intake", ae.action)] };
  }

  async function research(s: CaseState, config: LangGraphRunnableConfig) {
    const t = s.triage!;
    const evidence: Evidence[] = [];
    const contents: Content[] = [
      {
        role: "user",
        parts: [
          {
            text:
              `Inquiry (${t.requester}, ${t.category}): ${t.question}\nDrugs: ${t.drugs.join(", ") || "none named"}\n` +
              "Find the label passages (and trials if relevant) needed to answer it factually. " +
              "Stop calling tools when you have enough and reply DONE.",
          },
        ],
      },
    ];
    let tokens = 0;
    // tool steps are streamed live AND kept in the case state, so a reopened case shows them too
    const steps: StepEvent[] = [];
    const emit = (e: StepEvent) => {
      steps.push(e);
      config.writer?.(e);
    };
    for (let step = 0; step < maxSteps; step++) {
      const r = await deps.llm.generate({
        system:
          "You are the research step of a medical-information workflow. Use the tools to collect evidence. " +
          "Prefer search_labels; use drug_label for drugs it does not cover; search_trials only for off-label or research questions.",
        contents,
        tools: deps.tools.declarations,
      });
      tokens += r.tokens;
      contents.push(r.content);
      if (!r.calls.length) break;
      const responses: Content = { role: "user", parts: [] };
      for (const call of r.calls) {
        emit({ type: "tool_call", name: call.name, args: call.args } satisfies StepEvent);
        const started = Date.now();
        try {
          const out = await deps.tools.run(call.name, call.args);
          const added: Evidence[] = out.evidence.map((e, i) => ({ ...e, id: `E${evidence.length + i + 1}` }));
          evidence.push(...added);
          emit({
            type: "tool_result",
            name: call.name,
            ok: true,
            summary: out.summary,
            ms: Date.now() - started,
            evidence: added.map((e) => e.id),
          } satisfies StepEvent);
          responses.parts.push({
            functionResponse: {
              name: call.name,
              response: { evidence: added.map((e) => ({ id: e.id, title: e.title, text: e.text.slice(0, 900) })) },
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          emit({
            type: "tool_result",
            name: call.name,
            ok: false,
            summary: message,
            ms: Date.now() - started,
            evidence: [],
          } satisfies StepEvent);
          responses.parts.push({ functionResponse: { name: call.name, response: { error: message } } });
        }
      }
      contents.push(responses);
    }
    return { evidence, steps, tokens, audit: [log("researched", `${evidence.length} evidence items`)] };
  }

  async function draft(s: CaseState) {
    const t = s.triage!;
    if (t.category === "out_of_scope" && !s.ae) {
      // a standard reply, written by code: nothing to research, nothing for a model to improvise
      return { draft: OUT_OF_SCOPE_REPLY, audit: [log("drafted", "standard out-of-scope reply")] };
    }
    const evidenceBlock = s.evidence.map((e) => `[${e.id}] ${e.title}\n${e.text}`).join("\n\n");
    const repair =
      s.verification && !s.verification.ok
        ? `\n\nYour previous draft failed these checks; fix them:\n- ${s.verification.problems.join("\n- ")}\n\nPrevious draft:\n${s.draft}`
        : "";
    const audience =
      t.requester === "patient"
        ? "The reader is a patient: plain language, no jargon, short sentences."
        : "The reader is a healthcare professional: precise, clinical language.";
    const r = await deps.llm.generate({
      system: `You write the body of a Medical Information response letter.
Use ONLY the evidence provided and cite it inline as [E1] or [E1, E3]: the specific excerpts behind each claim,
never ranges like [E1–E5]. Every paragraph with facts needs a citation.
Be balanced and factual: state what the label says, including warnings. Do not give individual treatment advice
(no "you should take/stop"), and do not write any "consult your clinician" paragraph: code adds that line.
If the evidence does not answer the question, say so plainly. Answer only the question asked: leave out label
content that does not bear on it (for example pregnancy or contraception when the question is about a rash).
No greeting, no sign-off, no disclaimers, no URLs: code adds those. Plain Markdown, no LaTeX.
${audience}`,
      contents: [
        {
          role: "user",
          parts: [{ text: `Question: ${t.question}\n\nEvidence:\n${evidenceBlock || "(none found)"}${repair}` }],
        },
      ],
      maxOutputTokens: 2048,
    });
    return {
      draft: r.text,
      tokens: r.tokens,
      repairs: s.verification && !s.verification.ok ? s.repairs + 1 : s.repairs,
      audit: [log(s.verification && !s.verification.ok ? "draft repaired" : "drafted")],
    };
  }

  async function verify(s: CaseState) {
    const v = verifyDraft(s.draft, new Set(s.evidence.map((e) => e.id)));
    return { verification: v, audit: [log("verified", v.ok ? "passed" : v.problems.join("; "))] };
  }

  async function compose(s: CaseState) {
    return { letter: composeLetter(s), audit: [log("letter composed")] };
  }

  async function review(s: CaseState) {
    const decision = interrupt({ letter: s.letter, ae: s.ae, verification: s.verification }) as ReviewDecision;
    return {
      review: decision,
      letter: decision.decision === "edit" && decision.text ? decision.text : s.letter,
      audit: [log(`review: ${decision.decision}`, decision.note, decision.reviewer)],
    };
  }

  async function finalize(s: CaseState) {
    const status = s.review?.decision === "reject" ? "closed without response" : "response approved for sending";
    return { audit: [log(status)] };
  }

  const graph = new StateGraph(State)
    .addNode("intake", intake)
    .addNode("classify", triage)
    .addNode("ae_intake", aeIntake)
    .addNode("research", research)
    .addNode("write_draft", draft)
    .addNode("check_draft", verify)
    .addNode("compose", compose)
    .addNode("human_review", review)
    .addNode("finalize", finalize)
    .addEdge(START, "intake")
    .addEdge("intake", "classify")
    .addConditionalEdges("classify", (s: CaseState) => {
      if (s.triage!.adverse_event.present) return "ae_intake";
      return s.triage!.category === "out_of_scope" ? "write_draft" : "research";
    })
    .addConditionalEdges("ae_intake", (s: CaseState) => (s.triage!.drugs.length ? "research" : "write_draft"))
    .addEdge("research", "write_draft")
    .addEdge("write_draft", "check_draft")
    .addConditionalEdges("check_draft", (s: CaseState) =>
      !s.verification!.ok && s.repairs < 1 ? "write_draft" : "compose",
    )
    .addEdge("compose", "human_review")
    .addEdge("human_review", "finalize")
    .addEdge("finalize", END);

  return graph.compile({ checkpointer });
}

export type CaseGraph = ReturnType<typeof buildGraph>;
export { Command, offLabelNotice };
