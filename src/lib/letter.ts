/**
 * The response letter is assembled by code around the model's body text:
 * standard notices, the reference list (only evidence that is actually cited, renumbered),
 * and links. The model never writes a URL or a regulatory notice.
 */
import type { CaseState } from "./graph";
import { safeToQuote } from "./safety";

export const offLabelNotice =
  "This information is provided in response to your unsolicited request. It may include information about uses " +
  "that are not in the approved prescribing information. It is not a recommendation to use any product outside its labeling.";

const patientNotice =
  "This letter shares what the official prescribing information says. It is not medical advice. " +
  "Please talk to your doctor or pharmacist before starting, stopping or changing any medicine.";

const seriousPatientNotice =
  "If symptoms are severe or getting worse, please seek medical care straight away (your doctor, an emergency " +
  "department, or your local emergency number).";

const clinicianLine = {
  hcp: "Decisions for an individual patient rest with the treating clinician, who can weigh this information against the full clinical picture.",
  other: "Your doctor or pharmacist can tell you what this means for you.",
};

const aeNotice =
  "Thank you for telling us about this experience. It has been recorded and passed to our drug safety team, " +
  "who may contact you for more details.";

export function composeLetter(s: Pick<CaseState, "triage" | "draft" | "evidence" | "ae" | "verification">): string {
  const t = s.triage!;
  const cited = s.verification?.cited ?? [];
  const byId = new Map(s.evidence.map((e) => [e.id, e]));
  // One reference per source section: several retrieved passages of the same label section
  // collapse into one numbered reference, numbered in order of first citation.
  const refs: { title: string; url?: string }[] = [];
  const order = new Map<string, number>();
  for (const id of cited) {
    const e = byId.get(id)!;
    let n = refs.findIndex((r) => r.title === e.title && r.url === e.url);
    if (n < 0) n = refs.push({ title: e.title, url: e.url }) - 1;
    order.set(id, n + 1);
  }
  const body = s.draft
    .replace(/\[(E\d+(?:\s*,\s*E\d+)*)\]/g, (_, group: string) => {
      const nums = [
        ...new Set(
          group
            .split(/\s*,\s*/)
            .map((id) => order.get(id))
            .filter((n): n is number => n !== undefined),
        ),
      ].sort((a, b) => a - b);
      return nums.length ? `[${nums.join(", ")}]` : "";
    })
    // an internal evidence id never reaches the reader, whatever form the model used
    .replace(/\s*\[E\d[^\]]*\]/g, "");

  const parts: string[] = [t.requester === "hcp" ? "Dear Healthcare Professional," : "Dear Enquirer,"];
  // the restated question comes from the model, so it is quoted only if it passes the same checks
  parts.push(safeToQuote(t.question) ? `Thank you for your enquiry: "${t.question}"` : "Thank you for your enquiry.");
  if (t.category === "off_label") parts.push(`> ${offLabelNotice}`);
  if (t.requester === "patient") parts.push(`> ${patientNotice}`);
  if (s.ae) parts.push(`> ${aeNotice}`);
  if (s.ae?.serious && t.requester !== "hcp") parts.push(`> ${seriousPatientNotice}`);
  parts.push(body.trim());
  // the referral to a clinician is standard text, not something the model writes (or has to cite)
  if (t.category !== "out_of_scope") parts.push(t.requester === "hcp" ? clinicianLine.hcp : clinicianLine.other);
  if (refs.length) {
    const lines = refs.map((r, i) => `${i + 1}. ${r.title}${r.url ? ` (${r.url})` : ""}`);
    parts.push(`**References**\n${lines.join("\n")}`);
  }
  parts.push("Kind regards,\nMedical Information");
  return parts.join("\n\n");
}
