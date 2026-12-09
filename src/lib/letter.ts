/**
 * The response letter is assembled by code around the model's body text:
 * standard notices, the reference list (only evidence that is actually cited, renumbered),
 * and links. The model never writes a URL or a regulatory notice.
 */
import type { CaseState } from "./graph";

export const offLabelNotice =
  "This information is provided in response to your unsolicited request. It may include information about uses " +
  "that are not in the approved prescribing information. It is not a recommendation to use any product outside its labeling.";

const patientNotice =
  "This letter shares what the official prescribing information says. It is not medical advice. " +
  "Please talk to your doctor or pharmacist before starting, stopping or changing any medicine.";

const aeNotice =
  "Thank you for telling us about this experience. It has been recorded and passed to our drug safety team, " +
  "who may contact you for more details.";

export function composeLetter(s: Pick<CaseState, "triage" | "draft" | "evidence" | "ae" | "verification">): string {
  const t = s.triage!;
  const cited = s.verification?.cited ?? [];
  const byId = new Map(s.evidence.map((e) => [e.id, e]));
  // One reference per source section: several retrieved passages of the same label section
  // collapse into one numbered reference, numbered in order of first citation.
  const refKey = (id: string) => {
    const e = byId.get(id)!;
    return `${e.title}|${e.url ?? ""}`;
  };
  const refs: string[] = [];
  const order = new Map<string, number>();
  for (const id of cited) {
    const key = refKey(id);
    if (!refs.includes(key)) refs.push(key);
    order.set(id, refs.indexOf(key) + 1);
  }
  const body = s.draft.replace(/\[(E\d+(?:\s*,\s*E\d+)*)\]/g, (_, group: string) => {
    const nums = [
      ...new Set(
        group
          .split(/\s*,\s*/)
          .map((id) => order.get(id))
          .filter((n): n is number => n !== undefined),
      ),
    ].sort((a, b) => a - b);
    return nums.length ? `[${nums.join(", ")}]` : "";
  });

  const parts: string[] = [t.requester === "hcp" ? "Dear Healthcare Professional," : "Dear Enquirer,"];
  parts.push(`Thank you for your enquiry: "${t.question}"`);
  if (t.category === "off_label") parts.push(`> ${offLabelNotice}`);
  if (t.requester === "patient") parts.push(`> ${patientNotice}`);
  if (s.ae) parts.push(`> ${aeNotice}`);
  parts.push(body.trim());
  if (refs.length) {
    const lines = refs.map((key, i) => {
      const [title, url] = key.split("|");
      return `${i + 1}. ${title}${url ? ` (${url})` : ""}`;
    });
    parts.push(`**References**\n${lines.join("\n")}`);
  }
  parts.push("Kind regards,\nMedical Information");
  return parts.join("\n\n");
}
