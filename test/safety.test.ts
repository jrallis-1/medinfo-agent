import { describe, expect, it } from "vitest";
import { aeCase, redact, verifyDraft } from "../src/lib/safety";

describe("redact", () => {
  it("removes emails, phones, dates of birth and record numbers", () => {
    const { text, redactions } = redact(
      "Mail me at jane.doe@example.com or call +30 210 123 4567. DOB: 12/03/1961. MRN 448812.",
    );
    expect(text).not.toMatch(/example\.com|123 4567|1961|448812/);
    expect(redactions.map((r) => r.kind).sort()).toEqual(["date_of_birth", "email", "id_number", "phone"]);
  });

  it("keeps clinical numbers and trial ids", () => {
    const input = "See NCT04280705; eGFR 25 mL/min, metformin 1000 mg twice daily, aged 62.";
    expect(redact(input).text).toBe(input);
  });
});

describe("aeCase", () => {
  const base = {
    present: true,
    event: "rash",
    suspect_drugs: ["lamotrigine"],
    patient_details: "45-year-old woman",
    reporter: "pharmacist",
    outcome: "",
    serious: false,
    seriousness_criteria: [],
  };
  const now = new Date("2026-12-09T10:00:00Z");

  it("is valid with all four minimum criteria; non-serious gets 72 h", () => {
    const c = aeCase(base, "rash after lamotrigine", now);
    expect(c.valid).toBe(true);
    expect(c.serious).toBe(false);
    expect(c.dueBy).toBe("2026-12-12T10:00:00.000Z");
  });

  it("lists missing criteria for follow-up", () => {
    const c = aeCase({ ...base, patient_details: "", reporter: "" }, "someone got a rash", now);
    expect(c.valid).toBe(false);
    expect(c.missing).toEqual(["Identifiable patient", "Identifiable reporter"]);
    expect(c.action).toContain("follow up");
  });

  it("raises seriousness from the text even when the model did not", () => {
    expect(aeCase(base, "she was admitted to ICU", now).serious).toBe(true);
    expect(aeCase(base, "she was admitted to ICU", now).dueBy).toBe("2026-12-10T10:00:00.000Z");
  });
});

describe("verifyDraft", () => {
  const ids = new Set(["E1", "E2"]);
  const long = "x".repeat(90);

  it("passes when every substantive paragraph cites retrieved evidence", () => {
    const v = verifyDraft(`${long} [E1].\n\n${long} [E1, E2].`, ids);
    expect(v).toEqual({ ok: true, problems: [], cited: ["E1", "E2"] });
  });

  it("flags unknown ids, uncited paragraphs, URLs and treatment advice", () => {
    const v = verifyDraft(
      `${long} [E7].\n\n${long} no citation.\n\nSee https://x.y and you should stop taking it [E1].`,
      ids,
    );
    expect(v.ok).toBe(false);
    expect(v.problems.join(" ")).toMatch(/never retrieved: E7/);
    expect(v.problems.join(" ")).toMatch(/without a citation/);
    expect(v.problems.join(" ")).toMatch(/URL/);
    expect(v.problems.join(" ")).toMatch(/treatment advice/);
  });
});
