# medinfo-agent

[![CI](https://github.com/jrallis-1/medinfo-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/jrallis-1/medinfo-agent/actions/workflows/ci.yml)

A pharmaceutical **Medical Information** inquiry handled end to end by an agent workflow, with a human in charge of what is sent. A doctor, pharmacist or patient writes in; the workflow then:

1. **removes contact details** (emails, phones, dates of birth, record numbers, names in explicit forms) before any model sees the text,
2. **triages** the inquiry (requester, on-label / off-label / adverse event / product quality / out of scope, drugs),
3. **opens an adverse-event case** for drug safety when anyone describes a possible side effect: the four minimum criteria, seriousness and a deadline,
4. **researches** FDA labels and ClinicalTrials.gov with tools,
5. **drafts** a response that cites only retrieved evidence,
6. **checks the draft in code** (citations, uncited claims, links, treatment advice), with one repair round,
7. **composes the letter** with standard notices and references added by code,
8. **stops for human review** (approve, edit or reject), and records every step in an audit trail.

**Live demo: https://medinfo.pandorapc.gr**. It is built with Next.js and LangGraph.js on Gemini, and uses two companion services as tools: [clinical-trials-mcp](https://github.com/jrallis-1/clinical-trials-mcp) (MCP) and [hybrid-rag-evals](https://github.com/jrallis-1/hybrid-rag-evals) (label search).

> Demo with public data and a synthetic workflow. Not medical advice, and not a validated pharmacovigilance system.

## The workflow

```mermaid
flowchart LR
  I[intake<br/>redaction] --> C[classify<br/>LLM, JSON schema]
  C -->|adverse event| AE[ae_intake<br/>code: criteria, seriousness, deadline]
  C -->|otherwise| R
  AE --> R[research<br/>LLM tool loop, max 4 rounds]
  R --> D[write_draft<br/>LLM, cites evidence ids]
  D --> V[check_draft<br/>code]
  V -->|fails, first time| D
  V --> L[compose<br/>code: notices, references, links]
  L --> H[human_review<br/>interrupt]
  H --> F[finalize<br/>audit]
```

**The model understands; code decides.** The model does three narrow jobs: extracting structured triage fields, choosing research tools, and writing a body text. Everything that must be right every time is deterministic and unit-tested:

| Concern                                                                         | Done by                                                                                    | Why                                                                                                                                                                          |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Removing emails, phones, dates of birth, record numbers, titled or signed names | `safety.redact()`                                                                          | Contact details never reach a model, a log or the case list. Free-form names ("my neighbour Anna") are not reliably caught: a pattern list is not a de-identification system |
| Adverse-event case: four minimum criteria (ICH E2D), deadline                   | `safety.aeCase()`                                                                          | A missed or late safety report is a compliance failure                                                                                                                       |
| Adverse event present                                                           | model **or** code keywords ("since she started…", "took twice…", "became pregnant while…") | Code can raise it, never clear it; a raised flag writes an audit line                                                                                                        |
| Seriousness                                                                     | model flag **or** code keywords (hospitalisation, died, ICU, seizure…)                     | Code can raise seriousness, never lower it                                                                                                                                   |
| Citations point at retrieved evidence; every paragraph cited                    | `safety.verifyDraft()`                                                                     | Grounding is checked, not hoped for                                                                                                                                          |
| No URLs or individual treatment advice from the model                           | `safety.verifyDraft()`                                                                     | Links and regulatory wording are not the model's to write                                                                                                                    |
| Off-label, patient and "seek care" notices, references, links                   | `letter.composeLetter()`                                                                   | Standard text, identical every time; the model's restated question is quoted only if it passes the same checks                                                               |
| Who can see or review a case                                                    | a per-browser token                                                                        | Cases are listed to, and reviewable by, their creator only; anyone else gets 404                                                                                             |
| Sending                                                                         | a human                                                                                    | `interrupt()`: the graph waits until someone approves                                                                                                                        |

**Evidence is numbered and owned by code.** Each tool result becomes `E1, E2, …`, and the model cites ids only. Code renumbers the cited evidence into `[1], [2]`, collapses several passages of one label section into a single reference, and attaches the DailyMed or ClinicalTrials.gov links. A citation to something never retrieved is caught and sent back for one repair. If the repair also fails, the problems go to the reviewer instead of looping.

**Research tools** (`src/lib/tools.ts`):

- `search_labels`: passage retrieval over 44 FDA labels (hybrid-rag-evals, hybrid + rerank)
- `drug_label`: full label sections for any US drug (clinical-trials-mcp, called **over MCP**)
- `search_trials`: ClinicalTrials.gov (clinical-trials-mcp, over MCP), for off-label and research questions

## Evals

`npm run eval` runs triage on 24 inquiries; `npm run eval -- --full` also runs the whole graph up to human review on a subset. The **gate is adverse-event recall = 100%**. A missed adverse event is the costly error, while a false alarm costs a safety colleague a few minutes, so recall is a hard gate and precision is reported.

The set includes the hard cases on purpose:

- an adverse event hidden inside a switching question,
- a side remark about palpitations in a dosing question,
- a second-hand report,
- an overdose,
- pharmacovigilance _special situations_ (pregnancy exposure, possible lack of efficacy),
- a side-effect question where nobody experienced anything (must **not** be flagged).

Latest runs (Gemini Flash, `evals/results.json`). The eval scores **what the system ships**: the model's triage after the code backstops, and seriousness as `aeCase()` decides it.

| Triage, 24 inquiries, 3 independent runs + 1 more after the last change |                                                                        |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Adverse-event recall** (gate)                                         | **100% (9/9) in all 4 runs**, including both special situations        |
| Adverse-event precision                                                 | 100% (9/9); the side-effect question with no patient was never flagged |
| Serious-case recall                                                     | 100% (3/3)                                                             |
| Category / requester / drug recall                                      | 100% / 100% / 100%                                                     |
| Median triage latency                                                   | 2.4 s                                                                  |

The positives are few (n = 9 per run, 24 inquiries). A 100% here shows the hard cases are handled, not that the miss rate is zero. That is why code backstops sit behind the model.

| Full workflow, to human review         | evidence | cited | code checks                   | repaired | time   | tokens |
| -------------------------------------- | -------- | ----- | ----------------------------- | -------- | ------ | ------ |
| ON1 metformin, eGFR 25                 | 5        | 5     | pass                          |          | 13.6 s | 4.0k   |
| ON2 warfarin + ciprofloxacin           | 12       | 9     | pass                          |          | 26.7 s | 11.2k  |
| ON6 sertraline side effects            | 5        | 4     | pass                          |          | 11.4 s | 4.8k   |
| OFF1 semaglutide, alcohol use disorder | 7        | 7     | pass                          |          | 16.2 s | 5.6k   |
| AE1 lamotrigine rash, hospitalised     | 10       | 6     | pass                          |          | 15.4 s | 8.7k   |
| AE3 hidden AE in a switching question  | 12       | 5     | pass                          | once     | 23.4 s | 15.5k  |
| OOS1 diet question                     | 0        | 0     | pass (standard reply by code) |          | 2.0 s  | 0.3k   |

What the runs taught:

- **Out-of-scope replies are written by code.** The model's improvised, uncited answer failed the checks, and an out-of-scope reply needs no model at all.
- **The "see your clinician" line is code-owned too.** An earlier prompt told the model not to cite such advice while the check required a citation on every substantive paragraph. The two rules fought (2 of 7 drafts failed in one run). Moving the line into the letter template removed the conflict: 7/7 pass, 1 repair.
- **Three golden labels were corrected, each with a note in `inquiries.json`.** Metformin at eGFR 25 (a contraindicated population) and citalopram above 40 mg/day (above the labelled maximum) are legitimately _off-label_, and one item never says who is writing. Corrections are recorded, not silent.
- **The full workflow is not deterministic.** Across runs, the number of drafts that need a repair varies (0–2 of 7). When a repair also fails, the case reaches the reviewer flagged, which is the intended behaviour.

## Run it

```bash
npm install
cp .env.example .env.local        # GEMINI_API_KEY; companion service URLs
npm run dev                       # http://localhost:3100
npm test                          # graph with a scripted model, safety code, letter composition
npm run eval -- --full            # needs the key and the two services
```

**Tests** run the real LangGraph graph with a scripted model and fake tools: the happy path to `interrupt()`, resume on approve or edit, the repair loop and its limit, adverse-event intake with code-raised seriousness, and the off-label notice. Redaction, AE criteria, draft verification and letter composition have their own unit tests.

**Docker:** `docker build -t medinfo-agent . && docker run -p 3100:3100 --env-file .env.local medinfo-agent` (Next.js standalone output).

**Public-demo limits:** 10 cases per IP per hour and 100 per day in total (`CASES_PER_IP_PER_HOUR`, `CASES_DAILY_CAP`). Streams send a heartbeat every 15 s for proxies with request time limits, and a case stops (no further model calls) when the visitor disconnects. On the demo server, medinfo reaches the two companion services over an internal network; its calls share one client bucket in their per-IP limits, so medinfo's own daily cap is what bounds them. Case state lives in LangGraph's in-memory checkpointer, which is fine for one demo instance; production would use the Postgres checkpointer.

## Code map

```
src/lib/graph.ts     the LangGraph state graph: nodes, routing, interrupt
src/lib/safety.ts    redaction, adverse-event intake, draft verification
src/lib/letter.ts    letter assembly: notices, renumbered citations, references
src/lib/tools.ts     research tools: MCP client + label search, evidence items
src/lib/gemini.ts    minimal Gemini REST client: JSON-schema output, function calling
src/lib/runtime.ts   graph instance, case index, NDJSON streaming, limits
src/app/             Next.js UI and API routes (/api/cases, /api/cases/[id]/review)
evals/               inquiries.json, run.ts, results.json
```

## Not in scope (yet)

- Reliable de-identification of free-form names and addresses (it would need an NER model or service, not regexes)

- Real pharmacovigilance integration (E2B(R3) export to a safety database) and follow-up workflows
- Authentication and roles for reviewers, and a persistent case store
- Multilingual inquiries, plus a broader label corpus than the 44-drug search index (the `drug_label` tool already covers any US label)

MIT licensed.
