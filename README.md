# Night Watch: Byte City Bank Real-Time Rule Engine

**Team: TailorTorch** | RUET CSE Fest 2K27, Byte City AI Hackathon, Mission 01 "Night Watch"

| | |
|---|---|
| Team | TailorTorch |
| Live service (base URL) | `https://tailortorch-nw.algo-oasis.com` |
| Health check | `GET /health` returns `{"status":"ok"}` |
| Decision endpoint | `POST /decide` (one event in, one response out) |
| Runtime | Node.js 22, zero runtime dependencies, one process |
| Rule compiler | Claude Haiku 5.5 via OpenRouter, with Sonnet 5.5 and Opus 5.5 fallbacks |

Night Watch is one HTTP service that plays the bank's night shift. For every event it:

1. puts the event in its right place in the night's order (`seq`), handling out-of-order delivery, duplicates and lost events;
2. keeps the bank's state for that night: balances, holds, freezes, verdicts and the full event history;
3. reads the live ruleset, whose rules arrive as spoken English, compiles each rule into an exact condition, and evaluates it;
4. answers with the one correct response: decision, reason codes, matched rules, actions, balance and facts.

---

## Complete system

```mermaid
flowchart TB
    subgraph Grader["Grader (automated nights)"]
        N1[Night deliveries<br/>in order, out of order,<br/>rush waves, duplicates, drops]
    end

    subgraph Service["TailorTorch Night Watch service (one Node.js process)"]
        direction TB
        H[GET /health]
        D[POST /decide]
        D --> PJ[Exact JSON parse<br/>BigInt, integer check]
        PJ --> VAL[Validation<br/>400 errors]
        VAL --> SES{Session}
        SES -->|SESSION_START| NEW[Create night<br/>accounts, config, rules]
        SES -->|known or restored| SEQ[Sequencer<br/>buffer, gap timeout,<br/>STALE_SEQ, duplicates,<br/>PAYLOAD_MISMATCH]
        NEW --> SEQ
        SEQ --> TYPE{Event type}
        TYPE -->|SESSION_START / RULES_UPDATE| RS[Ruleset<br/>compile every enabled rule]
        TYPE -->|ANALYST_VERDICT| VER[Release or capture hold<br/>mark fraud payee]
        TYPE -->|money in| CR[Credit account]
        TYPE -->|money out| PIPE[Pipeline<br/>frozen, funds, rules,<br/>hold capacity, freeze]
        TYPE -->|other events| HIST[Record in history]
        PIPE --> FEAT[Facts and features<br/>windows, Dhaka time]
        FEAT --> EVAL[Evaluator<br/>strict JSON semantics]
        EVAL --> COMB[Combine<br/>strictest decision,<br/>winning reasons]
        COMB --> LED[Ledger<br/>balances, holds, freezes]
        RS --> COMP[Rule compiler<br/>outcome parser,<br/>consensus, grounding,<br/>count vs sum repair]
        VER --> LED
        CR --> LED
        LED --> RESP[Response<br/>decision, reasons, rules,<br/>actions, balance, facts]
        HIST --> RESP
        RS --> RESP
        RESP --> STORE[Stored response<br/>for duplicates]
    end

    subgraph External["Outside the process"]
        LLM[(OpenRouter<br/>Claude Haiku 5.5,<br/>Sonnet and Opus fallbacks)]
        VOL[(Persistent volume /app/data<br/>journal per night,<br/>compile cache)]
    end

    N1 --> D
    N1 --> H
    COMP <-->|condition JSON| LLM
    COMP <-->|cached compiles| VOL
    STORE -->|append| VOL
    VOL -->|replay on boot| SES
    RESP --> N1
```

---

## Contents

- [Complete system](#complete-system)
- [Architecture](#architecture)
- [API contract](#api-contract)
- [Event ordering (sequencer)](#event-ordering-sequencer)
- [Decision pipeline and ledger](#decision-pipeline-and-ledger)
- [Rule compiler (English to rule)](#rule-compiler-english-to-rule)
- [Facts, features and evaluation](#facts-features-and-evaluation)
- [Reliability: restart recovery and timing](#reliability-restart-recovery-and-timing)
- [Assumptions and organizer clarifications](#assumptions-and-organizer-clarifications)
- [Run locally](#run-locally)
- [Tests and verification](#tests-and-verification)
- [Deploy](#deploy)
- [Repository layout](#repository-layout)

---

## Architecture

```mermaid
flowchart LR
    G[Grader] -->|POST /decide| S[server.js<br/>HTTP + exact JSON numbers]
    S --> V[validate.js<br/>400 errors]
    V -->|valid event| E[engine.js<br/>per-night session]
    E --> Q[Sequencer<br/>seq order, gap timeout,<br/>duplicates, 409s]
    Q --> P[Decision pipeline<br/>ledger, holds, freeze]
    P --> F[features.js<br/>facts + keyword table]
    P --> EV[evaluator.js<br/>strict JSON semantics]
    E -->|SESSION_START / RULES_UPDATE| C[compiler.js<br/>English to rule]
    C -->|consensus calls| L[(OpenRouter<br/>Claude Haiku 5.5)]
    C --> K[(compile cache)]
    E --> J[(journal<br/>/app/data)]
    P -->|response| G
```

- **One process, events of a night strictly in order.** Node's event loop runs each night's events in `seq` order, so no locks are needed and concurrent requests never interleave inside one night.
- **Nights are fully isolated** by `session_id`: separate balances, holds, history, rulesets and stored responses.
- **State is in memory and journaled to disk**, so a container restart rebuilds every night exactly (see [Reliability](#reliability-restart-recovery-and-timing)).

---

## API contract

| Method and path | Purpose |
|---|---|
| `GET /health` | `200 {"status":"ok"}` (also `/health/`, `HEAD`, query strings) |
| `POST /decide` | One event; returns the graded response |
| `GET /info` | Version, commit, uptime, memory, session and journal stats, LLM call stats |
| `/debug/*` | Token-protected inspection and test cleanup; returns 404 without `DEBUG_TOKEN` |

Response shapes follow Problem Statement section 8:

- Money events: `decision`, `reason_codes`, `matched_rules`, `actions`, `balance_after`, `facts`, `explanation`.
- Other events (`SESSION_START`, `RULES_UPDATE`, `ANALYST_VERDICT`, `LOGIN`, and the rest): the plain ACK.
- Errors: `400` (`MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`) and `409` (`STALE_SEQ`, `PAYLOAD_MISMATCH`).
- `explanation` is built from a template, never from the LLM, so it is deterministic.

---

## Event ordering (sequencer)

```mermaid
stateDiagram-v2
    [*] --> Validate
    Validate --> Rejected400: invalid, never takes a seq turn
    Validate --> CheckSeq: valid
    CheckSeq --> Replay: seq answered, same payload
    CheckSeq --> Mismatch409: seq answered, different payload
    CheckSeq --> Stale409: seq was given up
    CheckSeq --> Process: seq is next
    CheckSeq --> Buffer: seq is later
    Buffer --> Process: gap filled
    Buffer --> GiveUp: gap_timeout_ms passed
    GiveUp --> Process: missing seqs skipped
    Process --> Store: decision and state change
    Store --> [*]
    Replay --> [*]
```

- A later `seq` waits in a buffer until the gap is filled.
- If the gap is still open after `gap_timeout_ms`, every missing seq up to the lowest buffered one is given up; a late copy of a given-up seq gets `409 STALE_SEQ`.
- A duplicate (same `session_id`, `seq` and payload; `received_at` may differ) gets the stored response. Copies that arrive while the original is still processing share the same pending answer, so state changes exactly once.
- The same `seq` with a different payload gets `409 PAYLOAD_MISMATCH`.
- An event that fails validation (`400`) never takes its seq's turn.

---

## Decision pipeline and ledger

Problem Statement section 10.2, implemented in order in `src/engine.js`:

```mermaid
flowchart TD
    A[Money event] --> B{Money in?}
    B -->|SALARY_CREDIT / REMITTANCE_IN| B1[Credit, APPROVE NONE<br/>even into a frozen account]
    B -->|money out| C{Account frozen?}
    C -->|yes| C1[DECLINE ACCOUNT_FROZEN]
    C -->|no| D{Available at least amount?}
    D -->|no| D1[DECLINE INSUFFICIENT_FUNDS]
    D -->|yes| E[Evaluate rules<br/>priority, then id by code point<br/>a stop rule ends evaluation]
    E --> F[Combine: strictest wins<br/>DECLINE over HOLD over APPROVE]
    F --> G{HOLD and hour capacity used up?}
    G -->|yes| G1[APPROVE HOLD_CAPACITY_EXCEEDED]
    G -->|no| H[Apply decision]
    H --> I{Freeze rule matched?}
    I -->|yes| I1[FREEZE action, account frozen]
    I -->|no| J[Response]
    I1 --> J
    G1 --> J
```

- **APPROVE** debits the account; an approved `INTERNAL` transfer credits the receiving account immediately.
- **HOLD** reserves the amount and uses one slot of the Dhaka clock hour's analyst capacity. Capacity is never restored.
- **DECLINE** changes nothing, except a freeze, which lasts for the rest of the night.
- **ANALYST_VERDICT** on a hold: `FRAUD` releases the money back; `LEGIT` captures it and credits an `INTERNAL` receiver. A `FRAUD` verdict on a transfer marks the payee as `counterparty.confirmed_fraud`. A verdict on anything else is a no-op ACK.
- **All arithmetic is exact at any size.** Integers beyond 2^53 are parsed as BigInt (`src/num.js`), so balances, sums and percentages never round.

---

## Rule compiler (English to rule)

```mermaid
flowchart LR
    T[Rule text] --> CC{In cache?}
    CC -->|yes| OUT[Compiled rule]
    CC -->|no| O[Outcome parser<br/>decision, reason,<br/>freeze, stop]
    CC -->|no| LLM[2 parallel LLM calls<br/>condition JSON]
    LLM --> VAL[Schema check<br/>known facts and operators]
    VAL --> GR[Grounding<br/>numbers and quoted strings<br/>must appear in the text]
    GR --> RP[Count vs sum repair<br/>feature cue checks]
    RP --> VOTE{Candidates agree?<br/>order-insensitive}
    VOTE -->|yes| OUT
    VOTE -->|no| TB[3rd call breaks the tie]
    TB --> OUT
    O --> OUT
    OUT --> SAVE[(Cache<br/>memory and disk)]
```

- **The outcome is parsed deterministically.** Decision, reason, freeze and stop use the desk's fixed vocabulary (Rule Language section 1.7), so regexes decide them and the LLM only translates the condition. A freeze is applied only when the text says to freeze the account.
- **The condition is compiled by an LLM** (OpenRouter, `anthropic/claude-haiku-5.5`, low effort) with a system prompt holding the full keyword table and the desk conventions (`src/prompt.js`).
- **Consensus:** two parallel calls must agree; agreement ignores the order of `all`/`any` children and nesting. Otherwise a third call breaks the tie, and grounded candidates are preferred.
- **Grounding:** every number and quoted string in the compiled rule must appear in the rule text exactly (Rule Language: boundaries are said in digits, exactly as in the rule).
- **Feature cues:** sum features need sum wording, maximum features need "largest" style wording, and features that include the current event need "counting this one" style wording. A deterministic repair fixes count vs sum swaps for outgoing payments.
- **Undefined concepts** compile to `undefined.*` facts, which are always missing, as the Rule Language specifies. Type traps (`the string "7000"`, `the number 1`) are kept, never coerced.
- **Cache:** one compile per distinct rule text, shared across nights and persisted to `/app/data/compile-cache.json`. Concurrent requests for the same text share one in-flight compile.
- **Never 422.** Rule Language section 1.8: the expected answer is always the ACK. Rules are evaluated with whatever has finished compiling.

---

## Facts, features and evaluation

- **Built-in facts and every keyword-table feature** (`src/features.js`) follow Rule Language section 2: event-type filters, the key shared with the current event, inclusive `[t - W, t]` windows, whether the current event counts, `0` vs missing for empty windows, and Dhaka calendar and clock hour math (`src/time.js`).
- **Evaluation** (`src/evaluator.js`) uses strict JSON semantics: a missing or type-mismatched value makes a comparison false (`neq` and `not_in` included), `not(false)` is true, `true` never equals `1`, `contains_any` is NFC-normalized and case-insensitive, and empty lists behave as the Rule Language defines.
- **`facts`** echoes every built-in fact and feature used by the enabled rules (not `event.*` fields, not disabled rules).

---

## Reliability: restart recovery and timing

```mermaid
sequenceDiagram
    participant G as Grader
    participant S as Service
    participant D as /app/data volume
    G->>S: POST /decide (seq n)
    S->>S: decide and update state
    S->>D: append event and response to the night's journal
    S-->>G: response
    Note over S: container restarts
    S->>D: read every journal
    S->>S: replay recorded outcomes, no re-evaluation
    G->>S: POST /decide (duplicate of seq n)
    S-->>G: same stored response
```

- **Journal:** every processed event and its response is appended to `DATA_DIR/journal/<session>.jsonl`. On boot the service rebuilds every night by replaying the recorded outcomes, so balances, holds, freezes, verdicts, confirmed-fraud payees, stored duplicates and the next `seq` come back exactly. Verified on the live service: after a container restart, a duplicate got its identical answer and the restored balance was enforced.
- **Idle nights** leave memory after 3 hours but keep their journal, and reload on the next request.
- **Timing (8-second limit):** compile waits are measured from the event's arrival and capped at 6 s, and chained gap timeouts never hold an event more than 6 s. Measured live worst case: 3.7 s with 10 nights in parallel; median about 150 ms over the network.

---

## Assumptions and organizer clarifications

| Topic | Behavior | Source |
|---|---|---|
| Several matched rules | Strictest decision wins: DECLINE, then HOLD, then APPROVE | Organizer clarification |
| `reason_codes` | Only from matched rules whose decision is the winning decision | Organizer clarification |
| Duplicates | Same `session_id`, `seq` and payload; `received_at` may differ | Organizer clarification |
| Reason order | Evaluation order, each reason once; `NONE` dropped unless nothing else is left | Our reading |
| Gap timeout | Every missing seq up to the lowest buffered seq is given up at once | Our reading |
| Integers | `5000.0` and `1e3` are not integers (`INVALID_FIELD`) | Our reading of "integer" |
| Timestamps | Must be exactly `YYYY-MM-DDTHH:MM:SS+06:00` | Problem Statement format |
| Impossible values | `received_at` before `ts`, negative day counts or `avg_monthly_out`, `ref_seq < 1` are `INVALID_FIELD` | Our reading |
| Compile failure | Never 422; the ACK is always the expected answer | Rule Language section 1.8 |

---

## Run locally

```bash
npm install               # no runtime dependencies
cp .env.example .env      # put OPEN_ROUTER_API_KEY in .env
npm start                 # listens on $PORT (default 8080)
```

Node 22 is recommended (Node 21 or later is needed for exact big-integer JSON parsing). There is no build step.

---

## Tests and verification

```bash
npm run scenarios                 # 48 mechanics scenarios (no API key needed)
npm run replay                    # replays problem_set/Night_Watch_Night_0.json and diffs every field
COPIES=50 npm run replay          # 50 nights in parallel (load and isolation)
BASE_URL=https://your-host npm run replay   # same checks against the deployed service
```

| Check | Result |
|---|---|
| Mechanics scenarios | 48/48 |
| Night 0 (P-03) replay, local and live | 40/40 fields |
| 18 hand-written hard test nights (live LLM compile) | 730/730 fields |
| Independent judge simulator, all 9 scoring dimensions, 10 new nights in parallel on the live service | 100.00/100, 0 replies over 8 s |
| Rule compile accuracy (English rules vs ground truth) | 57/57, 65/65 and 172/172 on separate runs |

The judge simulator uses an independent BigInt reference engine and mirrors the grader's delivery: out-of-order waves, rush waves of about 30 concurrent requests, dropped events with late copies, duplicates, payload mismatches, invalid events and a twin night for isolation.

---

## Deploy

The service must stay up for the full 48-hour evaluation window.

- **Run exactly one instance.** State is per process.
- **Mount `/app/data` as a persistent volume** (Docker: `-v nightwatch-data:/app/data`). It holds the journal and the compile cache.
- Set `OPEN_ROUTER_API_KEY` as a secret. Never commit it.
- Start with the `Dockerfile` (`node:22-alpine`) or `npm start`. Health check path: `/health`.

| Env var | Default | Meaning |
|---|---|---|
| `OPEN_ROUTER_API_KEY` | none | **Required.** OpenRouter key used to compile rules |
| `LLM_MODEL` | `anthropic/claude-haiku-5.5` | OpenRouter model id |
| `LLM_FALLBACK_MODELS` | `anthropic/claude-sonnet-5.5,anthropic/claude-opus-5.5` | Tried by OpenRouter if the main model errors or is rate-limited |
| `LLM_EFFORT` | `low` | `low`, `medium` or `high` |
| `LLM_CONSENSUS` | `2` | Parallel compiles per rule; they must agree, or a third call breaks the tie |
| `PORT` | `8080` | HTTP port |
| `DATA_DIR` | `./data` (`/app/data` in Docker) | Journal and compile cache |
| `SESSION_IDLE_EVICT_MS` | `10800000` (3 h) | Idle nights leave memory; their journal stays |
| `DEBUG_TOKEN` | unset | Enables `/debug/*` (header `x-debug-token`). Unset means those routes are 404 |

---

## Repository layout

```
src/server.js     HTTP layer: /health, /decide, /info, /debug
src/validate.js   400 errors and strict field validation
src/engine.js     sessions, sequencer, decision pipeline, ledger, journal replay
src/journal.js    append-only per-night journal for restart recovery
src/features.js   built-in facts and every keyword-table feature
src/evaluator.js  condition evaluation with strict JSON semantics
src/compiler.js   English to rule: outcome parser, LLM consensus, grounding, cache
src/prompt.js     compiler system prompt (keyword table and desk conventions)
src/num.js        exact JSON numbers (BigInt) and integer detection
src/time.js       Dhaka time, calendar day and clock hour buckets
test/             mechanics scenarios and night replay
```
