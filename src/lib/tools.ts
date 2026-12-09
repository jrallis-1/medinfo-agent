/**
 * Research tools. Two services from the companion repos:
 *  - clinical-trials-mcp (MCP over Streamable HTTP): drug_label, search_trials, get_trial
 *  - hybrid-rag-evals (/search): passage retrieval over FDA labels (hybrid + rerank)
 * Every tool result is turned into numbered Evidence items; the model cites evidence ids,
 * and only code turns those ids into references and links.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FunctionDecl } from "./gemini";

export interface Evidence {
  id: string; // E1, E2, ...
  kind: "label" | "trial";
  title: string;
  drug?: string;
  section?: string;
  text: string;
  url?: string;
  source: string; // which tool produced it
}

export interface ToolResult {
  evidence: Omit<Evidence, "id">[];
  summary: string;
}

export interface ResearchTools {
  declarations: FunctionDecl[];
  run(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n).trimEnd()}…`);

export const DECLARATIONS: FunctionDecl[] = [
  {
    name: "search_labels",
    description:
      "Search passages of FDA prescribing information (44 common drugs) with hybrid retrieval and reranking. " +
      "Best for specific questions: contraindications, warnings, interactions, use in pregnancy, dosing.",
    parametersJsonSchema: {
      type: "object",
      properties: { query: { type: "string", description: "A focused search query, include the drug name" } },
      required: ["query"],
    },
  },
  {
    name: "drug_label",
    description:
      "Fetch whole sections of the current FDA label for any US drug by brand or generic name (openFDA). " +
      "Use when search_labels has no coverage or a full section is needed.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        sections: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "boxed_warning",
              "indications_and_usage",
              "dosage_and_administration",
              "contraindications",
              "warnings_and_cautions",
              "adverse_reactions",
              "drug_interactions",
              "use_in_specific_populations",
              "pregnancy",
            ],
          },
        },
      },
      required: ["name", "sections"],
    },
  },
  {
    name: "search_trials",
    description: "Search ClinicalTrials.gov for studies, e.g. ongoing research for an off-label use.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        condition: { type: "string" },
        intervention: { type: "string" },
        statuses: {
          type: "array",
          items: { type: "string", enum: ["RECRUITING", "ACTIVE_NOT_RECRUITING", "COMPLETED"] },
        },
      },
    },
  },
];

interface McpToolOutput {
  isError?: boolean;
  structuredContent?: any;
  content?: { text?: string }[];
}

export class ServiceTools implements ResearchTools {
  declarations = DECLARATIONS;
  private client?: Promise<Client>;

  constructor(private readonly cfg: { trialsMcpUrl: string; ragUrl: string; fetch?: typeof fetch }) {}

  private mcp(): Promise<Client> {
    this.client ??= (async () => {
      const c = new Client({ name: "medinfo-agent", version: "0.1.0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(this.cfg.trialsMcpUrl)));
      return c;
    })().catch((err) => {
      this.client = undefined;
      throw err;
    });
    return this.client;
  }

  private async callMcp(name: string, args: Record<string, unknown>): Promise<any> {
    let out: McpToolOutput;
    try {
      out = (await (
        await this.mcp()
      ).callTool({ name, arguments: args }, undefined, {
        timeout: 30_000,
      })) as McpToolOutput;
    } catch (err) {
      this.client = undefined; // reconnect next time (the service may have restarted)
      throw err;
    }
    if (out.isError) throw new Error(out.content?.map((c) => c.text).join(" ") || `${name} failed`);
    return out.structuredContent;
  }

  async run(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (name === "search_labels") {
      const url = `${this.cfg.ragUrl}/search?retriever=hybrid%2Brerank&k=5&q=${encodeURIComponent(String(args.query ?? ""))}`;
      const res = await (this.cfg.fetch ?? fetch)(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`label search HTTP ${res.status}`);
      const data = (await res.json()) as { hits: { drug: string; section: string; text: string; url?: string }[] };
      return {
        evidence: data.hits.map((h) => ({
          kind: "label",
          title: `${h.drug}: ${h.section.replace(/_/g, " ")}`,
          drug: h.drug,
          section: h.section,
          text: clip(h.text, 1600),
          url: h.url,
          source: "search_labels",
        })),
        summary: `${data.hits.length} passages`,
      };
    }
    if (name === "drug_label") {
      const d = await this.callMcp("drug_label", { ...args, maxCharsPerSection: 2500 });
      const brand = d.brandNames?.[0] ?? String(args.name);
      return {
        evidence: Object.entries(d.sections as Record<string, string>).map(([section, text]) => ({
          kind: "label",
          title: `${brand} (${d.genericNames?.[0] ?? ""}): ${section.replace(/_/g, " ")}`,
          drug: String(d.genericNames?.[0] ?? brand).toLowerCase(),
          section,
          text: clip(text, 2500),
          url: d.url,
          source: "drug_label",
        })),
        summary: `${brand} label, ${Object.keys(d.sections).length} sections (${d.effectiveDate})`,
      };
    }
    if (name === "search_trials") {
      const d = await this.callMcp("search_trials", { ...args, pageSize: 5 });
      return {
        evidence: (d.trials as any[]).map((t) => ({
          kind: "trial",
          title: `${t.nctId}: ${t.title}`,
          text: `Status ${t.status}; phases ${t.phases.join(", ") || "n/a"}; conditions ${t.conditions.join(", ")}; interventions ${t.interventions.join(", ")}; sponsor ${t.sponsor ?? "n/a"}.`,
          url: t.url,
          source: "search_trials",
        })),
        summary: `${d.totalCount} trials, showing ${d.trials.length}`,
      };
    }
    throw new Error(`unknown tool ${name}`);
  }
}
