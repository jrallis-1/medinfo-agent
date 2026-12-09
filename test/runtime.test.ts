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
