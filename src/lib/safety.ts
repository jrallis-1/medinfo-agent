/**
 * Deterministic safety code. The model extracts; code decides.
 *  - redact(): strip contact details before any model sees the inquiry
 *  - aeCase(): pharmacovigilance intake with the four minimum criteria (ICH E2D)
 *  - verifyDraft(): every claim cites evidence that was actually retrieved
 */

export interface Redaction {
  kind: "email" | "phone" | "date_of_birth" | "id_number" | "name";
  count: number;
}

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
// a date after "DOB / date of birth / born (on|in)": 12/03/1961, 1961-03-12, 3 March 1961, March 3, 1961, March 1961, 1961
const DATE = `(?:\\d{1,2}[/.\\-]\\d{1,2}[/.\\-]\\d{2,4}|\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH},?\\s+\\d{4}|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|${MONTH}\\s+\\d{4}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{4})`;

const PATTERNS: [Redaction["kind"], RegExp][] = [
  ["email", /[\w.+-]+@[\w-]+\.[\w.-]+/g],
  ["date_of_birth", new RegExp(`\\b(?:DOB|d\\.o\\.b\\.?|date of birth|born)(?:\\s+(?:on|in))?[:\\s]+${DATE}`, "gi")],
  // not preceded by a letter or digit, so trial ids like NCT04280705 survive
  // lot and batch numbers are kept: a product-quality complaint needs them
  [
    "phone",
    /(?<![\w+])(?<!\b(?:[Ll]ot|LOT|[Bb]atch|BATCH|[Ee]xp|EXP)\.?(?:\s*(?:[Nn]o|NO|[Nn]umber|NUMBER)\.?)?[\s:#-]*)(?:\+\d{1,3}[\s-]?)?(?:\(?\d{2,4}\)?[\s-]?)\d{3}[\s-]?\d{3,4}\b/g,
  ],
  ["id_number", /\b(?:MRN|patient id|SSN|AMKA)[:#\s]*[\w-]{4,}/gi],
  // names are hard to find reliably; these cover the explicit forms (titles, "my name is", sign-offs)
  [
    "name",
    /\b(?:(?:Mr|Mrs|Ms|Miss|Dr|Prof)\.?\s+[A-Z][a-z]+(?:[\s-][A-Z][a-z]+)?|(?<=\b[Mm]y name is\s+)[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?|(?<=\b(?:I'm|I am)\s+)(?!(?:Pregnant|Type|Allergic|Diabetic|Asthmatic|Epileptic|Breastfeeding|Nursing|Not|Sure|Unsure|Worried|Concerned|Currently|Taking|On|Off|Writing|Calling|Asking|Here|Now|Still|Also|Very|Really|So|Quite|Just|A|An|The)\b)[A-Z][a-z]+\s+(?!(?:Pregnant|Diabetic|Allergic|Sure|Whether)\b)[A-Z][a-z]+|(?<=\b(?:[Rr]egards|[Tt]hanks|[Ss]incerely),?\s*\n\s*)[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/g,
  ],
];

export function redact(text: string): { text: string; redactions: Redaction[] } {
  let out = text;
  const redactions: Redaction[] = [];
  for (const [kind, re] of PATTERNS) {
    const matches = out.match(re);
    if (matches?.length) {
      redactions.push({ kind, count: matches.length });
      out = out.replace(re, (m) => {
        // keep the title: "Dr. [NAME REMOVED]" still tells the reader a clinician wrote
        const title = kind === "name" ? m.match(/^(?:Mr|Mrs|Ms|Miss|Dr|Prof)\.?\s+/)?.[0] : undefined;
        return `${title ?? ""}[${kind.toUpperCase()} REMOVED]`;
      });
    }
  }
  return { text: out, redactions };
}

// ---------------------------------------------------------------------------------------------

export interface AeExtraction {
  present: boolean;
  event: string;
  suspect_drugs: string[];
  patient_details: string; // e.g. "62-year-old woman", "" if none
  reporter: string; // e.g. "physician", "patient", "" if unknown
  outcome: string;
  serious: boolean;
  seriousness_criteria: string[];
}

export interface AeCase {
  criteria: { name: string; met: boolean; value: string }[];
  valid: boolean; // all four minimum criteria present
  serious: boolean;
  action: string;
  dueBy: string; // ISO timestamp
  missing: string[];
}

/** Words that make a report serious regardless of what the model said. */
export const SERIOUS_TERMS =
  /\b(died|death|dead|fatal|life[- ]threatening|hospitali[sz](?:ed|ation)|(?:in|to|into) (?:the )?hospital|admitted|emergency room|ER visit|A&E|ICU|intensive care|disab(?:led|ility)|birth defect|congenital|anaphyla\w*|seizures?|unconscious|hard to wake)\b/i;

/**
 * Raise-only backstop for adverse-event detection: phrases where a person describes something
 * that happened after taking a medicine. Code never clears a model's "present"; it can only
 * add one, with an audit line, because a missed report costs far more than a false alarm.
 */
export const AE_TERMS =
  /\b(since (?:i|she|he|they|we|my \w+) (?:started|began|switched|have been taking)|since starting|after (?:starting|taking|switching)|(?:has|have|had) developed|developed (?:a|an|severe|bad)|reaction to|allergic reaction|overdose|took (?:twice|double|too many|an extra)|(?:became|got) pregnant (?:while|on)|admitted to hospital|hospitali[sz](?:ed|ation)|(?:it|this|the (?:medicine|medication|drug|tablets?|pills?|injections?)|my (?:medicine|medication|tablets|pills)) (?:has |have )?(?:stopped|isn't|is not|is no longer|not) working)\b/i;

export function aeCase(x: AeExtraction, inquiry: string, now = new Date()): AeCase {
  const criteria = [
    { name: "Identifiable patient", met: x.patient_details.trim().length > 0, value: x.patient_details },
    { name: "Identifiable reporter", met: x.reporter.trim().length > 0, value: x.reporter },
    { name: "Suspect product", met: x.suspect_drugs.length > 0, value: x.suspect_drugs.join(", ") },
    { name: "Adverse event", met: x.event.trim().length > 0, value: x.event },
  ];
  // code can only raise seriousness, never lower what the model flagged
  const serious = x.serious || SERIOUS_TERMS.test(inquiry);
  const hours = serious ? 24 : 72;
  const valid = criteria.every((c) => c.met);
  return {
    criteria,
    valid,
    serious,
    missing: criteria.filter((c) => !c.met).map((c) => c.name),
    action: valid
      ? `Forward to pharmacovigilance within ${hours} h${serious ? " (serious)" : ""}.`
      : `Forward to pharmacovigilance within ${hours} h and follow up for: ${criteria
          .filter((c) => !c.met)
          .map((c) => c.name.toLowerCase())
          .join(", ")}.`,
    dueBy: new Date(now.getTime() + hours * 3_600_000).toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------

export const URL_RE = /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\./i;
/** Individual treatment advice: the letter states what the label says; the clinician decides. */
export const ADVICE_RE =
  /\b(I (?:would )?recommend|we recommend|you should (?:take|stop|start|increase|decrease|double|switch)|(?:stop|start|keep) taking|(?:increase|decrease|double|halve) (?:your|the) dose|it is safe for you|you can safely)\b/i;

/** Text from the model that is quoted into the letter (e.g. the restated question) gets the same checks. */
export function safeToQuote(text: string): boolean {
  return !URL_RE.test(text) && !ADVICE_RE.test(text) && text.length <= 300;
}

export interface Verification {
  ok: boolean;
  problems: string[];
  cited: string[];
}

/** A one-sentence lead-in to a list ("The label lists:") needs no citation; a claim before it does. */
const isLeadIn = (p: string) => /:\s*$/.test(p) && !/[.!?]\s+\S/.test(p);

export function verifyDraft(draft: string, evidenceIds: Set<string>): Verification {
  const problems: string[] = [];
  const cited = new Set<string>();
  for (const m of draft.matchAll(/\[(E\d+(?:\s*,\s*E\d+)*)\]/g)) {
    for (const id of m[1]!.split(/\s*,\s*/)) cited.add(id);
  }
  const unknown = [...cited].filter((id) => !evidenceIds.has(id));
  if (unknown.length) problems.push(`Cites evidence that was never retrieved: ${unknown.join(", ")}`);

  // anything in [E...] brackets that is not a plain list of ids, e.g. a range [E1–E17]: it would
  // not be renumbered into the letter, and "everything from E1 to E17" supports no specific claim
  const malformed = [...draft.matchAll(/\[E\d[^\]]*\]/g)]
    .map((m) => m[0])
    .filter((b) => !/^\[E\d+(?:\s*,\s*E\d+)*\]$/.test(b));
  if (malformed.length) {
    problems.push(
      `Citation(s) not in the form [E1] or [E1, E3]: ${malformed.slice(0, 3).join(" ")}. Cite the specific excerpts that support each claim; no ranges.`,
    );
  }

  const paragraphs = draft
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    // substantive paragraphs only: not headings, not short lines, and not a lead-in that ends with ":"
    // (it introduces a list whose items are checked themselves)
    .filter((p) => p && !/^#/.test(p) && p.length > 80 && !isLeadIn(p));
  // with no evidence at all there is nothing to cite (e.g. a standard out-of-scope reply)
  const uncited = evidenceIds.size === 0 ? [] : paragraphs.filter((p) => !/\[E\d+(?:\s*,\s*E\d+)*\]/.test(p));
  if (uncited.length) {
    problems.push(
      `${uncited.length} substantive paragraph(s) without a citation, starting: "${uncited[0]!.slice(0, 70)}…"`,
    );
  }
  if (URL_RE.test(draft)) problems.push("Contains a URL; links are added by code from the evidence list.");
  if (ADVICE_RE.test(draft)) {
    problems.push("Gives individual treatment advice; medical information must stay factual.");
  }
  return { ok: problems.length === 0, problems, cited: [...cited].filter((id) => evidenceIds.has(id)) };
}
