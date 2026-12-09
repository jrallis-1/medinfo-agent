import { describe, expect, it } from "vitest";
import type { Triage } from "../src/lib/graph";
import { composeLetter } from "../src/lib/letter";
import type { Evidence } from "../src/lib/tools";

const triage: Triage = {
  requester: "hcp",
  category: "on_label",
  drugs: ["lamotrigine"],
  question: "Is rash a known side effect of lamotrigine?",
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
const ev = (id: string, title: string): Evidence => ({
  id,
  kind: "label",
  title,
  text: "",
  url: `https://dailymed.example/${title.split(":")[0]}`,
  source: "search_labels",
});

describe("composeLetter", () => {
  it("collapses passages of the same section into one reference and renumbers", () => {
    const letter = composeLetter({
      triage,
      draft: "Rash is in the boxed warning [E2, E3]. DRESS is a warning [E5]. Again [E3].",
      evidence: [
        ev("E1", "lamotrigine: indications"),
        ev("E2", "lamotrigine: boxed warning"),
        ev("E3", "lamotrigine: boxed warning"),
        ev("E5", "lamotrigine: warnings and cautions"),
      ],
      ae: null,
      verification: { ok: true, problems: [], cited: ["E2", "E3", "E5"] },
    });
    expect(letter).toContain("Rash is in the boxed warning [1]. DRESS is a warning [2]. Again [1].");
    expect(letter).toContain("1. lamotrigine: boxed warning (https://dailymed.example/lamotrigine)");
    expect(letter).toContain("2. lamotrigine: warnings and cautions");
    expect(letter).not.toContain("3. ");
    expect(letter).not.toContain("indications"); // uncited evidence is not listed
  });

  it("drops citations to evidence that failed verification", () => {
    const letter = composeLetter({
      triage,
      draft: "Claim [E9].",
      evidence: [],
      ae: null,
      verification: { ok: false, problems: ["x"], cited: [] },
    });
    expect(letter).toContain("Claim .");
    expect(letter).not.toContain("References");
  });
});

describe("composeLetter: audit round 1", () => {
  const ae = {
    criteria: [],
    valid: true,
    serious: true,
    action: "",
    dueBy: "2026-12-10T10:00:00.000Z",
    missing: [],
  };
  it("adds a code-owned 'seek care' line for a serious adverse event reported by a patient", () => {
    const letter = composeLetter({
      triage: { ...triage, requester: "patient" },
      draft: "x",
      evidence: [],
      ae,
      verification: { ok: true, problems: [], cited: [] },
    });
    expect(letter).toContain("seek medical care straight away");
  });

  it("does not quote a restated question that carries a link or advice", () => {
    const letter = composeLetter({
      triage: { ...triage, question: "Visit www.example.com and stop taking it?" },
      draft: "x",
      evidence: [],
      ae: null,
      verification: { ok: true, problems: [], cited: [] },
    });
    expect(letter).toContain("Thank you for your enquiry.");
    expect(letter).not.toContain("example.com");
  });
});

describe("composeLetter: no internal ids reach the reader", () => {
  it("drops citations the code could not renumber (e.g. ranges)", () => {
    const letter = composeLetter({
      triage,
      draft: "Not addressed by the labels [E1–E17]. Myopathy is a warning [E2]. See also [E4–E8, E12].",
      evidence: [ev("E2", "atorvastatin: warnings and cautions")],
      ae: null,
      verification: { ok: false, problems: ["x"], cited: ["E2"] },
    });
    expect(letter).not.toMatch(/\[E/);
    expect(letter).toContain("Not addressed by the labels. Myopathy is a warning [1]. See also.");
  });
});
