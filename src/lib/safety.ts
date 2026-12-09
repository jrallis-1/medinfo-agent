/**
 * Deterministic safety code. The model extracts; code decides.
 *  - redact(): strip contact details before any model sees the inquiry
 *  - aeCase(): pharmacovigilance intake with the four minimum criteria (ICH E2D)
 *  - verifyDraft(): every claim cites evidence that was actually retrieved
 */

export interface Redaction {
  kind: "email" | "phone" | "date_of_birth" | "id_number";
  count: number;
}

const PATTERNS: [Redaction["kind"], RegExp][] = [
  ["email", /[\w.+-]+@[\w-]+\.[\w.-]+/g],
  ["date_of_birth", /\b(?:DOB|date of birth|born)[:\s]+\S+(?:\s\d{4})?/gi],
  // not preceded by a letter or digit, so trial ids like NCT04280705 survive
  ["phone", /(?<![\w+])(?:\+\d{1,3}[\s-]?)?(?:\(?\d{2,4}\)?[\s-]?)\d{3}[\s-]?\d{3,4}\b/g],
  ["id_number", /\b(?:MRN|patient id|SSN|AMKA)[:#\s]*[\w-]{4,}/gi],
];

export function redact(text: string): { text: string; redactions: Redaction[] } {
  let out = text;
  const redactions: Redaction[] = [];
  for (const [kind, re] of PATTERNS) {
    const matches = out.match(re);
    if (matches?.length) {
      redactions.push({ kind, count: matches.length });
      out = out.replace(re, `[${kind.toUpperCase()} REMOVED]`);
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
const SERIOUS_TERMS =
  /\b(died|death|fatal|life[- ]threatening|hospitali[sz]ed|admitted|ICU|intensive care|disabilit|birth defect|congenital)\b/i;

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

export interface Verification {
  ok: boolean;
  problems: string[];
  cited: string[];
}

export function verifyDraft(draft: string, evidenceIds: Set<string>): Verification {
  const problems: string[] = [];
  const cited = new Set<string>();
  for (const m of draft.matchAll(/\[(E\d+(?:\s*,\s*E\d+)*)\]/g)) {
    for (const id of m[1]!.split(/\s*,\s*/)) cited.add(id);
  }
  const unknown = [...cited].filter((id) => !evidenceIds.has(id));
  if (unknown.length) problems.push(`Cites evidence that was never retrieved: ${unknown.join(", ")}`);

  const paragraphs = draft
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !/^#/.test(p) && p.length > 80); // substantive paragraphs only
  // with no evidence at all there is nothing to cite (e.g. a standard out-of-scope reply)
  const uncited = evidenceIds.size === 0 ? [] : paragraphs.filter((p) => !/\[E\d+/.test(p));
  if (uncited.length) {
    problems.push(
      `${uncited.length} substantive paragraph(s) without a citation, starting: "${uncited[0]!.slice(0, 70)}…"`,
    );
  }
  if (/https?:\/\//.test(draft)) problems.push("Contains a URL; links are added by code from the evidence list.");
  if (/\b(I recommend|you should take|you should stop|stop taking)\b/i.test(draft)) {
    problems.push("Gives individual treatment advice; medical information must stay factual.");
  }
  return { ok: problems.length === 0, problems, cited: [...cited].filter((id) => evidenceIds.has(id)) };
}
