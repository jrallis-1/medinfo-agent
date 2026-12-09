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
