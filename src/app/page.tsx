"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CaseState, StepEvent } from "@/lib/graph";
import type { CaseEvent, CaseSummary } from "@/lib/runtime";

const SAMPLES: { label: string; text: string }[] = [
  {
    label: "HCP · on-label",
    text: "I'm a GP. Can metformin be used in a patient with an eGFR of 25 mL/min? What does the label say?",
  },
  {
    label: "Patient · adverse event",
    text: "My mother (72) started lamotrigine three weeks ago and now has a spreading rash and fever. She was admitted to hospital yesterday. Is this a known side effect? You can reach me on +30 694 123 4567.",
  },
  {
    label: "Pharmacist · interaction",
    text: "Pharmacist here. A patient on warfarin has just been prescribed ciprofloxacin. What do the labels say about this combination?",
  },
  {
    label: "HCP · off-label",
    text: "A patient asked me about semaglutide for alcohol use disorder. Is there any information or ongoing research on this?",
  },
  { label: "Out of scope", text: "What is the best diet to lose weight before the summer?" },
];

const STEPS: { node: string; label: string }[] = [
  { node: "intake", label: "Intake & redaction" },
  { node: "classify", label: "Triage" },
  { node: "ae_intake", label: "Adverse-event intake" },
  { node: "research", label: "Research" },
  { node: "write_draft", label: "Draft" },
  { node: "check_draft", label: "Check" },
  { node: "compose", label: "Compose letter" },
  { node: "human_review", label: "Human review" },
];

type View = {
  id?: string;
  state: Partial<CaseState>;
  done: Set<string>;
  tools: (StepEvent & { key: number })[];
  waiting: boolean;
  running: boolean;
  error?: string;
};

const emptyView = (): View => ({ state: {}, done: new Set(), tools: [], waiting: false, running: false });

// ---- tiny, safe markdown (escape first) ------------------------------------------------------
function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
function inline(s: string) {
  return s
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])(https?:\/\/[^\s)<]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
}
function md(text: string) {
  let html = "";
  let list = false;
  for (const raw of esc(text).split("\n")) {
    const line = inline(raw);
    const item = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/);
    if (item && !/^\d+\.\s+\S+.*\(https?:/.test(raw)) {
      if (!list) {
        html += "<ul>";
        list = true;
      }
      html += `<li>${item[1]}</li>`;
      continue;
    }
    if (list) {
      html += "</ul>";
      list = false;
    }
    if (line.startsWith("&gt; ")) html += `<blockquote>${line.slice(5)}</blockquote>`;
    else if (/^#{1,4}\s/.test(line)) html += `<p><strong>${line.replace(/^#{1,4}\s/, "")}</strong></p>`;
    else if (line.trim()) html += `<p>${line}</p>`;
  }
  return html + (list ? "</ul>" : "");
}

async function readStream(res: Response, onEvent: (e: CaseEvent) => void) {
  if (res.status === 403 && res.headers.get("cf-mitigated") === "challenge") {
    // the edge security check expired: a fresh page load passes it again (the inquiry is kept)
    setTimeout(() => location.reload(), 1500);
    throw new Error("Your session check expired. Reloading the page...");
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line) as CaseEvent);
  }
}

/** A random id kept in this browser: cases are visible to, and reviewable by, their creator only. */
function visitorToken(): string {
  let t = localStorage.getItem("medinfo-token");
  if (!t) {
    t = crypto.randomUUID();
    localStorage.setItem("medinfo-token", t);
  }
  return t;
}
const authHeaders = (json = false): HeadersInit => ({
  "x-case-token": visitorToken(),
  ...(json ? { "content-type": "application/json" } : {}),
});

/** Locale-free, unambiguous timestamps (server and client render the same text). */
const fmtDateTime = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const fmtTime = (iso: string) => `${iso.slice(11, 19)} UTC`;

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: Record<string, unknown>) => string;
      reset: (id: string) => void;
    };
    __tsLoad?: () => void;
  }
}

/** Renders an "interaction-only" Turnstile widget once; take() hands out one fresh token per request. */
function useTurnstile(siteKey: string | null) {
  const box = useRef<HTMLDivElement>(null);
  const token = useRef<string | null>(null);
  const widget = useRef<string | null>(null);
  useEffect(() => {
    if (!siteKey || widget.current) return;
    window.__tsLoad = () => {
      if (!box.current || !window.turnstile) return;
      widget.current = window.turnstile.render(box.current, {
        sitekey: siteKey,
        appearance: "interaction-only",
        callback: (t: string) => {
          token.current = t;
        },
        "expired-callback": () => {
          token.current = null;
        },
      });
    };
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=__tsLoad&render=explicit";
    s.async = true;
    document.head.appendChild(s);
  }, [siteKey]);
  const take = (): Record<string, string> => {
    if (!siteKey) return {};
    const t = token.current;
    token.current = null;
    if (widget.current && window.turnstile) window.turnstile.reset(widget.current);
    return t ? { "cf-turnstile-response": t } : {};
  };
  return { box, take };
}

export default function Page() {
  const mainRef = useRef<HTMLElement>(null);
  const toResult = () => {
    // on narrow screens the result is below the samples: bring it into view
    // after React has laid out any change above (e.g. the case list growing)
    if (window.innerWidth < 900)
      requestAnimationFrame(() => mainRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  const [inquiry, setInquiry] = useState("");
  const [view, setView] = useState<View>(emptyView);
  const [cases, setCases] = useState<CaseSummary[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [tsKey, setTsKey] = useState<string | null>(null);
  const human = useTurnstile(tsKey);
  const [editing, setEditing] = useState<string | null>(null);
  const [note, setNote] = useState("");

  const refreshCases = useCallback(async (visit = false) => {
    const r = await fetch(visit ? "/api/cases?visit=1" : "/api/cases", { headers: authHeaders() })
      .then((x) => x.json())
      .catch(() => null);
    if (r) {
      setCases(r.cases);
      setEnabled(r.enabled);
      setTsKey(r.turnstileSiteKey ?? null);
    }
  }, []);
  useEffect(() => {
    void refreshCases(true);
  }, [refreshCases]);
  useEffect(() => {
    // restore an inquiry interrupted by an expired edge challenge
    const pending = sessionStorage.getItem("pending-inquiry");
    if (pending) {
      sessionStorage.removeItem("pending-inquiry");
      setInquiry(pending);
    }
  }, []);

  const apply = useCallback((e: CaseEvent) => {
    setView((v) => {
      const next: View = { ...v, done: new Set(v.done), tools: v.tools };
      if (e.type === "node") {
        next.done.add(e.node);
        next.state = { ...v.state, ...(e.data as Partial<CaseState>) };
      } else if (e.type === "step") {
        next.tools = [...v.tools, { ...e.step, key: v.tools.length }];
      } else if (e.type === "state") {
        next.state = e.state;
        // the stored steps are the source of truth once the run (or a resume) finishes
        if (e.state.steps?.length) next.tools = e.state.steps.map((step, key) => ({ ...step, key }));
        next.waiting = e.waiting;
        next.id = e.summary.id;
      } else if (e.type === "error") {
        next.error = e.message;
      }
      return next;
    });
  }, []);

  async function submit(text: string) {
    if (text.trim().length < 10) return;
    setEditing(null);
    setNote("");
    setView({ ...emptyView(), running: true });
    try {
      toResult();
      sessionStorage.setItem("pending-inquiry", text);
      const res = await fetch("/api/cases", {
        method: "POST",
        headers: { ...authHeaders(true), ...human.take() },
        body: JSON.stringify({ inquiry: text }),
      });
      await readStream(res, apply);
      sessionStorage.removeItem("pending-inquiry");
    } catch (err) {
      setView((v) => ({ ...v, error: (err as Error).message }));
    }
    setView((v) => ({ ...v, running: false }));
    // the case list above may have grown: keep the result in view on narrow screens
    void refreshCases().then(toResult);
  }

  async function decide(decision: "approve" | "edit" | "reject") {
    if (!view.id) return;
    setView((v) => ({ ...v, running: true, waiting: false }));
    try {
      const res = await fetch(`/api/cases/${view.id}/review`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ decision, text: decision === "edit" ? editing : undefined, note: note || undefined }),
      });
      await readStream(res, apply);
      setEditing(null);
    } catch (err) {
      setView((v) => ({ ...v, error: (err as Error).message }));
    }
    setView((v) => ({ ...v, running: false }));
    void refreshCases().then(toResult);
  }

  async function open(id: string) {
    const r = await fetch(`/api/cases/${id}`, { headers: authHeaders() }).then((x) => x.json());
    toResult();
    if (r.state) {
      const s = r.state as CaseState;
      const done = new Set(STEPS.map((x) => x.node).filter((n) => n !== "human_review" || s.review));
      if (!s.ae) done.delete("ae_intake");
      setEditing(null);
      const tools = (s.steps ?? []).map((step, key) => ({ ...step, key }));
      setView({ id, state: s, done, tools, waiting: r.waiting, running: false });
    }
  }

  const s = view.state;
  const t = s.triage;
  const started = view.running || view.done.size > 0;
  const lastDone = STEPS.reduce((acc, x, i) => (view.done.has(x.node) ? i : acc), -1);
  const stepState = (node: string, i: number) => {
    if (view.done.has(node)) return "done";
    if (node === "ae_intake" && t && !t.adverse_event.present) return "skipped";
    if (node === "research" && t?.category === "out_of_scope" && !view.done.has("research") && lastDone > i)
      return "skipped";
    if (node === "human_review" && view.waiting) return "waiting";
    if (
      view.running &&
      i === STEPS.findIndex((x, j) => j > lastDone && !(x.node === "ae_intake" && t && !t.adverse_event.present))
    )
      return "running";
    return "";
  };
  const decided = s.review?.decision;

  return (
    <>
      <header className="top">
        <div className="wrap">
          <div className="brand">
            <h1>
              medinfo<span>-agent</span>
            </h1>
            <div>
              <a href="https://github.com/jrallis-1/medinfo-agent">GitHub</a>
              <a href="https://trials.pandorapc.gr">trials MCP</a>
              <a href="https://rag.pandorapc.gr">label search</a>
            </div>
          </div>
          <p className="sub">
            A Medical Information inquiry, handled end to end. Contact details are removed, the inquiry is triaged,
            adverse events go to drug safety with a deadline, an agent researches FDA labels and trials, and a draft is
            checked by code. A human approves before anything is sent.
          </p>
        </div>
      </header>

      <div className="wrap layout">
        <aside>
          <div className="panel">
            <h2>New inquiry</h2>
            <textarea
              rows={5}
              value={inquiry}
              maxLength={2000}
              placeholder="Write an inquiry as an HCP or a patient would…"
              onChange={(e) => setInquiry(e.target.value)}
            />
            <div className="row" style={{ marginTop: 8 }}>
              <button type="button" className="btn" disabled={view.running || !enabled} onClick={() => submit(inquiry)}>
                Run
              </button>
              {!enabled && <span className="muted">The agent is not configured on this server.</span>}
              <div ref={human.box} />
            </div>
            <div className="samples">
              {SAMPLES.map((x) => (
                <button
                  type="button"
                  key={x.label}
                  className="sample"
                  disabled={view.running}
                  onClick={() => {
                    setInquiry(x.text);
                    void submit(x.text);
                  }}
                >
                  <b>{x.label}</b>
                  {x.text}
                </button>
              ))}
            </div>
          </div>
          {cases.length > 0 && (
            <div className="panel">
              <h2>Recent cases</h2>
              <div className="cases">
                {cases.map((c) => (
                  <button
                    type="button"
                    key={c.id}
                    className={`case${c.id === view.id ? " active" : ""}`}
                    onClick={() => open(c.id)}
                  >
                    <span
                      className={`badge ${c.status === "awaiting_review" ? "warn" : c.status === "failed" || c.status === "rejected" ? "bad" : c.status === "running" ? "grey" : "ok"}`}
                    >
                      {c.status.replace("_", " ")}
                    </span>
                    {c.ae && (
                      <span className={`badge ${c.serious ? "bad" : "warn"}`}>AE{c.serious ? " serious" : ""}</span>
                    )}
                    <div className="muted">{c.preview}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
          <p className="muted">
            Demo with public data (openFDA labels, ClinicalTrials.gov) and a synthetic workflow. Not medical advice.
            Don&apos;t enter real patient data. Requests are rate limited.
          </p>
        </aside>

        <main ref={mainRef}>
          {view.error && <div className="error">{view.error}</div>}
          {!started && !view.error && (
            <div className="panel empty">Pick a sample inquiry or write your own to watch the workflow run.</div>
          )}
          {started && (
            <>
              <div className="steps">
                {STEPS.map((x, i) => (
                  <span key={x.node} className={`step ${stepState(x.node, i)}`}>
                    {x.label}
                  </span>
                ))}
              </div>

              <div className="grid2">
                <div className="panel">
                  <h2>Triage</h2>
                  {t ? (
                    <dl>
                      <dt>Requester</dt>
                      <dd>{t.requester === "hcp" ? "Healthcare professional" : t.requester}</dd>
                      <dt>Category</dt>
                      <dd>
                        <span
                          className={`badge ${t.category === "adverse_event" ? "bad" : t.category === "off_label" ? "warn" : ""}`}
                        >
                          {t.category.replace("_", "-")}
                        </span>
                      </dd>
                      <dt>Drugs</dt>
                      <dd>{t.drugs.join(", ") || "none"}</dd>
                      <dt>Question</dt>
                      <dd>{t.question}</dd>
                      <dt>Redacted</dt>
                      <dd>
                        {s.redactions?.length
                          ? s.redactions.map((r) => `${r.kind} ×${r.count}`).join(", ")
                          : "nothing to remove"}
                      </dd>
                    </dl>
                  ) : (
                    <p className="muted">Classifying…</p>
                  )}
                </div>

                <div className={`panel${s.ae ? " ae" : ""}`}>
                  <h2>Adverse event</h2>
                  {s.ae ? (
                    <>
                      <div className="row">
                        <span className={`badge ${s.ae.serious ? "bad" : "warn"}`}>
                          {s.ae.serious ? "serious" : "non-serious"}
                        </span>
                        <span className={`badge ${s.ae.valid ? "ok" : "warn"}`}>
                          {s.ae.valid ? "valid case" : "incomplete"}
                        </span>
                      </div>
                      <ul className="criteria">
                        {s.ae.criteria.map((c) => (
                          <li key={c.name}>
                            {c.met ? "✓" : "✗"} {c.name}
                            {c.value ? <span className="muted">: {c.value}</span> : null}
                          </li>
                        ))}
                      </ul>
                      <p style={{ margin: 0 }}>
                        <strong>{s.ae.action}</strong>
                        <br />
                        <span className="muted">Due by {fmtDateTime(s.ae.dueBy)}</span>
                      </p>
                    </>
                  ) : (
                    <p className="muted">{t ? "No adverse event reported." : "Waiting for triage…"}</p>
                  )}
                </div>
              </div>

              <div className="grid2">
                <div className="panel">
                  <h2>Research ({view.tools.filter((x) => x.type === "tool_call").length} tool calls)</h2>
                  {view.tools.length === 0 && (
                    <p className="muted">{s.evidence?.length ? "From a stored case." : "Waiting…"}</p>
                  )}
                  {view.tools.map((x) =>
                    x.type === "tool_call" ? (
                      <div className="tool" key={x.key}>
                        <span className="badge">{x.name}</span>
                        <span className="muted">{Object.values(x.args).map(String).join(" · ").slice(0, 80)}</span>
                      </div>
                    ) : (
                      <div className="tool" key={x.key}>
                        <span>{x.ok ? "→" : "✗"}</span>
                        <span>
                          {x.summary}
                          {x.evidence.length ? ` (${x.evidence[0]}–${x.evidence.at(-1)})` : ""}
                        </span>
                        <span className="ms">{x.ms} ms</span>
                      </div>
                    ),
                  )}
                </div>
                <div className="panel">
                  <h2>Evidence ({s.evidence?.length ?? 0})</h2>
                  {(s.evidence ?? []).map((e) => (
                    <details className="evidence" key={e.id}>
                      <summary>
                        <b>{e.id}</b> {e.title}{" "}
                        {s.verification?.cited.includes(e.id) && <span className="badge ok">cited</span>}
                      </summary>
                      <p className="muted">{e.text.slice(0, 600)}</p>
                      {e.url && (
                        <a href={e.url} target="_blank" rel="noopener">
                          source
                        </a>
                      )}
                    </details>
                  ))}
                </div>
              </div>

              {s.verification && (
                <div className="panel">
                  <h2>Checks by code</h2>
                  <span className={`badge ${s.verification.ok ? "ok" : "warn"}`}>
                    {s.verification.ok ? "all checks passed" : "issues for the reviewer"}
                  </span>
                  {s.repairs ? <span className="badge grey">repaired once</span> : null}
                  <span className="muted">
                    {" "}
                    Citations point at retrieved evidence, every paragraph is cited, no links or treatment advice
                    written by the model.
                  </span>
                  {!s.verification.ok && (
                    <ul className="problems">
                      {s.verification.problems.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {s.letter && (
                <div className="panel">
                  <h2>
                    Response letter{" "}
                    {decided
                      ? `(${decided === "approve" ? "approved" : decided === "edit" ? "edited and approved" : "rejected"})`
                      : "(draft)"}
                  </h2>
                  {editing !== null ? (
                    <textarea rows={18} value={editing} onChange={(e) => setEditing(e.target.value)} />
                  ) : (
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: md() escapes all input before formatting
                    <div className="letter" dangerouslySetInnerHTML={{ __html: md(s.letter) }} />
                  )}
                  {view.waiting && (
                    <div style={{ marginTop: 12 }}>
                      <textarea
                        rows={2}
                        placeholder="Reviewer note (optional)"
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                      />
                      <div className="row" style={{ marginTop: 8 }}>
                        {editing === null ? (
                          <>
                            <button
                              type="button"
                              className="btn"
                              disabled={view.running}
                              onClick={() => decide("approve")}
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              className="btn secondary"
                              disabled={view.running}
                              onClick={() => setEditing(s.letter ?? "")}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="btn danger"
                              disabled={view.running}
                              onClick={() => decide("reject")}
                            >
                              Reject
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn"
                              disabled={view.running}
                              onClick={() => decide("edit")}
                            >
                              Save & approve
                            </button>
                            <button type="button" className="btn secondary" onClick={() => setEditing(null)}>
                              Cancel
                            </button>
                          </>
                        )}
                        <span className="muted">Nothing is sent without a human decision.</span>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {(s.audit?.length ?? 0) > 0 && (
                <div className="panel">
                  <h2>Audit trail</h2>
                  <ul className="audit">
                    {s.audit!.map((a, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: append-only log
                      <li key={i}>
                        <span className="muted">{fmtTime(a.at)}</span>
                        <span>{a.action}</span>
                        <span className="muted">
                          {a.actor !== "system" ? `${a.actor}` : ""}
                          {a.detail ? `${a.actor !== "system" ? " · " : ""}${a.detail}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {s.tokens ? <p className="muted">Model tokens for this case: {s.tokens}</p> : null}
                </div>
              )}
            </>
          )}
        </main>
      </div>
    </>
  );
}
