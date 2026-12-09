/**
 * Minimal Gemini client (REST). Two modes the graph needs:
 *  - json(): structured output validated against a JSON Schema (responseJsonSchema)
 *  - chat(): function calling with tools declared as JSON Schema
 * Low thinking level: thinking tokens count against the output limit.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface LlmConfig {
  apiKey: string;
  model: string;
  fetch?: FetchLike;
}

export interface Part {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}
export interface Content {
  role: "user" | "model";
  parts: Part[];
}
export interface FunctionDecl {
  name: string;
  description: string;
  parametersJsonSchema: unknown;
}

interface Raw {
  candidates?: { content?: Content; finishReason?: string }[];
  usageMetadata?: { totalTokenCount?: number };
  error?: { message?: string };
}

export interface LlmResult {
  content: Content;
  text: string;
  calls: { name: string; args: Record<string, unknown> }[];
  finishReason?: string;
  tokens: number;
}

/** The model interface the graph depends on; tests pass a scripted fake. */
export interface Llm {
  generate(req: {
    system: string;
    contents: Content[];
    tools?: FunctionDecl[];
    jsonSchema?: unknown;
    maxOutputTokens?: number;
  }): Promise<LlmResult>;
}

export class GeminiLlm implements Llm {
  constructor(private readonly cfg: LlmConfig) {}

  async generate(req: Parameters<Llm["generate"]>[0]): Promise<LlmResult> {
    const doFetch = this.cfg.fetch ?? fetch;
    const res = await doFetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.cfg.model)}:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.cfg.apiKey },
        signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.system }] },
          contents: req.contents,
          ...(req.tools?.length ? { tools: [{ functionDeclarations: req.tools }] } : {}),
          generationConfig: {
            temperature: 0,
            maxOutputTokens: req.maxOutputTokens ?? 2048,
            thinkingConfig: { thinkingLevel: "low" },
            ...(req.jsonSchema ? { responseMimeType: "application/json", responseJsonSchema: req.jsonSchema } : {}),
          },
        }),
      },
    );
    const data = (await res.json()) as Raw;
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${data.error?.message ?? "error"}`);
    const cand = data.candidates?.[0];
    const content: Content = cand?.content?.parts ? cand.content : { role: "model", parts: [] };
    return {
      content,
      text: content.parts
        .filter((p) => p.text && !p.thought)
        .map((p) => p.text)
        .join("")
        .trim(),
      calls: content.parts
        .filter((p) => p.functionCall)
        .map((p) => ({ name: p.functionCall!.name, args: p.functionCall!.args ?? {} })),
      finishReason: cand?.finishReason,
      tokens: data.usageMetadata?.totalTokenCount ?? 0,
    };
  }
}

/** Structured output helper: parse and validate with a zod-like `parse`. */
export async function generateJson<T>(
  llm: Llm,
  system: string,
  prompt: string,
  jsonSchema: unknown,
  parse: (v: unknown) => T,
): Promise<{ value: T; tokens: number }> {
  const r = await llm.generate({ system, contents: [{ role: "user", parts: [{ text: prompt }] }], jsonSchema });
  let raw: unknown;
  try {
    raw = JSON.parse(r.text);
  } catch {
    throw new Error(`Model did not return JSON (finish: ${r.finishReason})`);
  }
  return { value: parse(raw), tokens: r.tokens };
}
