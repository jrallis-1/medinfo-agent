import { describe, expect, it } from "vitest";
import { AE_TERMS, aeCase, redact, SERIOUS_TERMS, safeToQuote, verifyDraft } from "../src/lib/safety";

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

describe("audit round 1: redaction", () => {
  it.each([
    "born on 3 March 1961",
    "DOB: 12/03/1961",
    "date of birth 1961-03-12",
    "born March 3, 1961",
    "born in 1961",
    "d.o.b. 3rd of March 1961",
  ])("removes the whole date of birth: %s", (text) => {
    const out = redact(`Patient ${text}, on warfarin.`).text;
    expect(out).not.toMatch(/1961|March|03/);
    expect(out).toContain("[DATE_OF_BIRTH REMOVED]");
  });

  it("removes names in explicit forms but keeps drugs and clinical words", () => {
    const out = redact(
      "My name is Maria Testopoulou. Dr. Papadopoulos prescribed Ozempic.\nRegards,\nNikos Kappa",
    ).text;
    expect(out).not.toMatch(/Maria|Testopoulou|Papadopoulos|Nikos|Kappa/);
    expect(out).toContain("Ozempic");
  });
});

describe("audit round 1: seriousness and AE backstops", () => {
  it.each([
    "required hospitalization",
    "went to the emergency room",
    "is now disabled",
    "had a seizure",
    "hard to wake",
  ])("treats '%s' as serious", (phrase) => {
    expect(SERIOUS_TERMS.test(phrase)).toBe(true);
  });

  it.each([
    "since she started atorvastatin",
    "after starting lamotrigine",
    "took twice his dose",
    "became pregnant while on valproate",
  ])("AE keyword backstop fires on '%s'", (phrase) => {
    expect(AE_TERMS.test(phrase)).toBe(true);
  });

  it("does not fire on general questions", () => {
    expect(AE_TERMS.test("What are the most common side effects of sertraline?")).toBe(false);
    expect(AE_TERMS.test("Is it safe to take ibuprofen while 32 weeks pregnant?")).toBe(false);
  });

  it("quotes model text only when it carries no links or advice", () => {
    expect(safeToQuote("Is rash a known side effect of lamotrigine?")).toBe(true);
    expect(safeToQuote("See www.example.com for details")).toBe(false);
    expect(safeToQuote("You should stop taking it")).toBe(false);
  });
});

describe("audit round 2", () => {
  it("keeps lot and batch numbers (product-quality complaints need them)", () => {
    const out = redact("Lot 2024-123456, batch: 778 1234, call me on 694 123 4567").text;
    expect(out).toContain("Lot 2024-123456");
    expect(out).toContain("batch: 778 1234");
    expect(out).toContain("[PHONE REMOVED]");
  });

  it("redacts a date of birth without a year and self-introductions, keeping titles", () => {
    expect(redact("d.o.b. 3rd of March").text).toContain("[DATE_OF_BIRTH REMOVED]");
    const out = redact("Hi, I'm Maria Kostas. I am John Smith. Dr. Smith referred her.").text;
    expect(out).not.toMatch(/Maria|Kostas|John|Smith/);
    expect(out).toContain("Dr. [NAME REMOVED]");
  });

  it("does not make a report serious just because a hospital is mentioned", () => {
    expect(SERIOUS_TERMS.test("hospital pharmacist here: the tablets stopped working")).toBe(false);
    expect(SERIOUS_TERMS.test("she was taken to hospital")).toBe(true);
  });

  it("raises an AE for a medicine that is not working, not for a website", () => {
    expect(AE_TERMS.test("it is not working after 6 weeks")).toBe(true);
    expect(AE_TERMS.test("the website is not working")).toBe(false);
  });
});

describe("audit round 3: names must not swallow clinical facts", () => {
  it.each([
    ["I am Pregnant and on metformin", "Pregnant"],
    ["I'm Not Sure Whether to stop", "Not Sure"],
    ["I am Type 2 diabetic", "Type 2"],
    ["I'm Allergic to penicillin", "Allergic"],
    ["I'm Very Worried About this", "Very Worried"],
  ])("keeps '%s'", (text, kept) => {
    expect(redact(text).text).toContain(kept);
  });

  it("still redacts a first and last name after I'm / I am", () => {
    expect(redact("I'm Maria Kostas, a pharmacist").text).toBe("I'm [NAME REMOVED], a pharmacist");
  });

  it("keeps batch numbers written as 'batch no.'", () => {
    expect(redact("batch no. 12345678 looks odd").text).toContain("12345678");
  });
});

describe("citation ranges (found in a live case)", () => {
  const ids = new Set(["E1", "E2", "E3", "E4"]);
  const long = "The provided prescribing information does not specifically address switching statins in this situation";
  it("rejects ranges and other malformed citations", () => {
    const v = verifyDraft(`${long} [E1–E4].\n\n${long} [E2, E3].`, ids);
    expect(v.ok).toBe(false);
    expect(v.problems.join(" ")).toMatch(/not in the form \[E1\].*\[E1–E4\]/);
    expect(v.problems.join(" ")).toMatch(/without a citation/); // a range does not count as a citation
  });
  it("accepts single ids and lists", () => {
    expect(verifyDraft(`${long} [E1].\n\n${long} [E2, E3].`, ids).ok).toBe(true);
  });
});

describe("lead-in sentences (false positive found in a live case)", () => {
  const ids = new Set(["E1", "E2"]);
  it("does not require a citation on a sentence that introduces a list", () => {
    const draft =
      "The prescribing information details the following warnings regarding muscle toxicity and statin management:\n\n" +
      "- Atorvastatin can cause myopathy and rhabdomyolysis and should be discontinued if CK is markedly elevated [E1].\n" +
      "- Simvastatin carries the same warnings, with higher risk at 80 mg daily than at lower dosages [E2].";
    expect(verifyDraft(draft, ids).ok).toBe(true);
  });
  it("still flags list items without citations", () => {
    const draft =
      "The prescribing information details the following warnings regarding muscle toxicity and statin management:\n\n" +
      "Atorvastatin can cause myopathy and rhabdomyolysis and should be discontinued if CK is markedly elevated.";
    expect(verifyDraft(draft, ids).ok).toBe(false);
  });
});

describe("verifyDraft: audit round 1", () => {
  const ids = new Set(["E1", "E2"]);
  it("does not treat a bracketed note starting with E as a malformed citation", () => {
    const v = verifyDraft("Warfarin effects are increased by ciprofloxacin, per the label [E1]. [Emphasis added]", ids);
    expect(v.problems.join(" ")).not.toMatch(/malformed|range/i);
  });
  it("exempts only one-sentence lead-ins from the citation check", () => {
    const claim = "Ciprofloxacin raises the INR about two-fold in patients taking warfarin. Monitor as follows:";
    expect(verifyDraft(`${claim}\n\n- INR within 3 days [E1]`, ids).ok).toBe(false);
    const leadIn = "The prescribing information lists the following monitoring steps for this combination:";
    expect(verifyDraft(`${leadIn}\n\n- INR within 3 days [E1]`, ids).ok).toBe(true);
  });
});
