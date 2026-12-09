import { describe, expect, it } from "vitest";
import type { Llm } from "../src/lib/gemini";
import { configure, getCase, listCases, runCase } from "../src/lib/runtime";
import { DECLARATIONS } from "../src/lib/tools";

const triage = {
  requester: "patient",
  category: "out_of_scope",
  drugs: [],
  question: "Diet?",
  adverse_event: {
    present: false,
    event: "",
    suspect_drugs: [],
    patient_details: "",
    reporter: "",
    outcome: "",
    serious: false,
    seriousness_criteria: [],
  },
};
const llm: Llm = {
  async generate() {
    return {
      content: { role: "model", parts: [{ text: JSON.stringify(triage) }] },
      text: JSON.stringify(triage),
      calls: [],
      tokens: 1,
    };
  },
};

describe("runtime: privacy and isolation", () => {
  it("lists only the visitor's own cases, with previews built from redacted text", async () => {
    configure({ llm, tools: { declarations: DECLARATIONS, run: async () => ({ evidence: [], summary: "" }) } });
    const owner = "aaaaaaaa-1111-2222-3333-444444444444";
    for await (const _ of runCase("c1", { inquiry: "Mail me at jane@example.com about a diet please", owner })) {
      // drain
    }
    const mine = listCases(owner);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.preview).not.toContain("jane@example.com");
    expect(mine[0]!.preview).toContain("[EMAIL REMOVED]");
    expect(listCases("bbbbbbbb-1111-2222-3333-444444444444")).toHaveLength(0);
    expect(await getCase("c1", "bbbbbbbb-1111-2222-3333-444444444444")).toBeNull(); // someone else cannot open or review it
    expect(await getCase("c1", owner)).not.toBeNull();
  });
});

describe("runtime: usage analytics", () => {
  it("records one row per case with the REDACTED question and the outcome", async () => {
    const rows: Record<string, unknown>[] = [];
    configure(
      { llm, tools: { declarations: DECLARATIONS, run: async () => ({ evidence: [], summary: "" }) } },
      { events: { record: (e) => void rows.push(e as unknown as Record<string, unknown>) } },
    );
    const owner = "cccccccc-1111-2222-3333-444444444444";
    for await (const _ of runCase("c2", { inquiry: "Call me on +30 694 123 4567 about a diet", owner }, undefined, {
      ip: "203.0.113.7",
      country: "GR",
    })) {
      // drain
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "case", ip: "203.0.113.7", country: "GR" });
    expect(String(rows[0]!.question)).not.toContain("694");
    expect(String(rows[0]!.question)).toContain("[PHONE REMOVED]");
    expect(rows[0]!.detail).toMatchObject({ category: "out_of_scope", ae: false });
  });
});
