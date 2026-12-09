# medinfo-agent

[![CI](https://github.com/jrallis-1/medinfo-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/jrallis-1/medinfo-agent/actions/workflows/ci.yml)

A pharmaceutical **Medical Information** inquiry handled end to end by an agent workflow, with a human in charge of what is sent. A doctor, pharmacist or patient writes in; the workflow then:

1. **removes contact details** before any model sees the text,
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

| Concern                                                       | Done by                                                    | Why                                                       |
| ------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------- |
| Removing emails, phones, dates of birth, record numbers       | `safety.redact()`                                          | Contact details never reach a model or a log              |
| Adverse-event case: four minimum criteria (ICH E2D), deadline | `safety.aeCase()`                                          | A missed or late safety report is a compliance failure    |
| Seriousness                                                   | model flag **or** code keywords (hospitalised, died, ICU…) | Code can raise seriousness, never lower it                |
| Citations point at retrieved evidence; every paragraph cited  | `safety.verifyDraft()`                                     | Grounding is checked, not hoped for                       |
| No URLs or individual treatment advice from the model         | `safety.verifyDraft()`                                     | Links and regulatory wording are not the model's to write |
| Off-label and patient notices, references, links              | `letter.composeLetter()`                                   | Standard text, identical every time                       |
| Sending                                                       | a human                                                    | `interrupt()`: the graph waits until someone approves     |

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

Latest run (Gemini Flash, `evals/results.json`):

| Triage, 24 inquiries               |                                                                      |
| ---------------------------------- | -------------------------------------------------------------------- |
| **Adverse-event recall** (gate)    | **100% (9/9)**, including both special situations                    |
| Adverse-event precision            | 100% (9/9); the side-effect question with no patient was not flagged |
| Serious-case recall                | 100% (3/3)                                                           |
| Category / requester / drug recall | 100% / 100% / 100%                                                   |
| Median triage latency              | 2.3 s                                                                |

| Full workflow, to human review         | evidence | cited | code checks                   | repaired | time   | tokens |
| -------------------------------------- | -------- | ----- | ----------------------------- | -------- | ------ | ------ |
| ON1 metformin, eGFR 25                 | 5        | 5     | pass                          |          | 7.5 s  | 4.0k   |
| ON2 warfarin + ciprofloxacin           | 11       | 9     | pass                          |          | 19.7 s | 11.0k  |
| ON6 sertraline side effects            | 5        | 4     | pass                          |          | 10.3 s | 4.7k   |
| OFF1 semaglutide, alcohol use disorder | 7        | 7     | pass                          | once     | 20.3 s | 7.5k   |
| AE1 lamotrigine rash, hospitalised     | 10       | 6     | pass                          |          | 16.6 s | 9.0k   |
| AE3 hidden AE in a switching question  | 13       | 5     | pass                          | once     | 27.1 s | 17.3k  |
| OOS1 diet question                     | 0        | 0     | pass (standard reply by code) |          | 2.1 s  | 0.3k   |

What the first runs taught:

- **Out-of-scope replies are now written by code.** The model's improvised uncited answer failed the checks, and an out-of-scope reply needs no model at all.
- **Three golden labels were corrected, each with a note in `inquiries.json`.** Metformin at eGFR 25 (a contraindicated population) and citalopram above 40 mg/day (above the labelled maximum) are legitimately _off-label_, and in one item the text never says who is writing. Corrections are recorded, not silent.
- **The repair round earns its place.** Two of seven drafts failed a check (an uncited paragraph) and passed after one repair.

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

**Public-demo limits:** 10 cases per IP per hour and 100 per day in total (`CASES_PER_IP_PER_HOUR`, `CASES_DAILY_CAP`). Streams send a heartbeat every 15 s for proxies with request time limits. Case state lives in LangGraph's in-memory checkpointer, which is fine for one demo instance; production would use the Postgres checkpointer.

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

- Real pharmacovigilance integration (E2B(R3) export to a safety database) and follow-up workflows
- Authentication and roles for reviewers, and a persistent case store
- Multilingual inquiries, plus a broader label corpus than the 44-drug search index (the `drug_label` tool already covers any US label)

MIT licensed.
