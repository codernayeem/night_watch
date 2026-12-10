# Night Watch — Byte City Bank real-time rule engine

RUET CSE Fest 2K27 AI Hackathon, Mission 01.

One HTTP service:

- `GET /health` → `{"status":"ok"}`
- `POST /decide` → one event in, the one correct response out

It keeps per-night state (balances, holds, freezes, history), orders events by `seq` (out-of-order, duplicates, lost events), turns the desk's spoken English rules into exact rules, and runs them.

## Run

```bash
npm install               # no runtime dependencies
cp .env.example .env      # put OPEN_ROUTER_API_KEY in .env
npm start                 # listens on $PORT (default 8080)
```

Node 20+ is required. There is no build step.

## Test

```bash
npm run scenarios                 # synthetic mechanics tests (no API key needed)
npm run replay                    # replays problem_set/Night_Watch_Night_0.json and diffs every field
COPIES=50 npm run replay          # 50 nights in parallel (load + isolation)
BASE_URL=https://your-host npm run replay   # same checks against the deployed service
```

## Deploy

The service must stay up for the full 48-hour window, so use an always-on host. Free tiers that sleep won't work.

- **Run exactly one instance / one process.** State is in memory and journaled to `DATA_DIR`.
- **Mount `/app/data` as a persistent volume** (Docker: `-v nightwatch-data:/app/data`). It holds `journal/<session>.jsonl` (every processed event with its response) and `compile-cache.json`. On boot the server rebuilds every night from the journal, so a restart keeps balances, holds, freezes, duplicates and the next seq. Without the volume a restart loses every night in progress.
- Set `OPEN_ROUTER_API_KEY` in the host's environment or secrets. It is the only required variable. Never commit it.
- Start command: `npm start`, or use the `Dockerfile`.
- Health check path: `/health`.

| Env var | Default | Meaning |
|---|---|---|
| `OPEN_ROUTER_API_KEY` | — | **Required.** OpenRouter key used to compile rules |
| `LLM_MODEL` | `anthropic/claude-haiku-5.5` | OpenRouter model id |
| `LLM_FALLBACK_MODELS` | `anthropic/claude-sonnet-5.5,anthropic/claude-opus-5.5` | Tried by OpenRouter if the main model errors or is rate-limited |
| `LLM_EFFORT` | `low` | `low` / `medium` / `high` |
| `LLM_CONSENSUS` | `2` | Parallel compiles per rule; they must agree, or a third call breaks the tie |
| `PORT` | `8080` | HTTP port |
| `DATA_DIR` | `./data` (`/app/data` in Docker) | Journal + compile cache; `off` disables both |
| `SESSION_IDLE_EVICT_MS` | `10800000` (3 h) | Idle nights leave memory; their journal stays and they reload on the next request |
| `DEBUG_TOKEN` | unset | Enables `/debug/*` (send as `x-debug-token` header). Unset means those routes are 404. |

## Internal endpoints

- `GET /info` (public): version, commit, uptime, session count, memory (MB), events in memory, journal size, LLM calls/failures/cost.
- With `DEBUG_TOKEN` set (header `x-debug-token: <token>`):
  - `GET /debug/rules`: every rule text seen and what it compiled to, plus failures.
  - `POST /debug/compile` `{"text": "..."}`: compile one rule on the server.
  - `GET /debug/sessions`: summary of every night (next seq, buffered seqs, compiling).
  - `GET /debug/session/<id>`: balances, holds, frozen, compiled rules, recent responses.
  - `POST /debug/reset` `{"prefix": "JDG-"}` or `{"all": true}`: delete matching nights from memory and the journal (the compile cache is kept). Use after testing on the deploy.

## Architecture

```
src/server.js     HTTP layer
src/validate.js   400 errors (MALFORMED_JSON, MISSING_FIELD, INVALID_FIELD, UNKNOWN_TYPE)
src/engine.js     sessions, sequencer (gap timeout, duplicates, 409s), decision pipeline, ledger
src/features.js   built-in facts + every feature of the keyword table
src/evaluator.js  condition evaluation (missing / type mismatch → false, strict JSON types)
src/compiler.js   English → rule: deterministic outcome parse + Claude for the condition, consensus, cache
src/prompt.js     compiler system prompt (keyword table + desk conventions)
```

**Sequencer.** Each session processes events strictly in `seq` order on Node's single thread, so no locks are needed.

- A later `seq` waits in a buffer.
- If a gap is still open after `gap_timeout_ms`, the missing seqs are given up, and a late copy of one gets `409 STALE_SEQ`.
- A duplicate gets the stored response. The same `seq` with a different payload gets `409 PAYLOAD_MISMATCH`.
- An invalid event (400) never takes a seq's turn.

**Compiler.**
- The outcome words (decision, reason, freeze, stop) come from a fixed vocabulary, so they are parsed with regexes.
- The condition is compiled by an LLM via OpenRouter (Claude Haiku 5.5 by default), with two parallel calls that must agree. A third call breaks a tie.
- Every number and quoted string must be grounded in the text.
- Concepts the keyword table does not define are kept as `undefined.*` leaves, which evaluate as missing.
- Results are cached by rule text, in memory and in `data/compile-cache.json`.
- `SESSION_START` / `RULES_UPDATE` reply ACK after the compile finishes, or after 6.5 s at most. Later events wait for the compile.
- The service never answers 422.

## Assumptions (not explicit in the statement)

- **Several matching rules** (confirmed by the organizers): the decision is the strictest (DECLINE > HOLD > APPROVE), and `reason_codes` come only from matched rules whose decision is that winning decision. Our reading on top: evaluation order, de-duplicated, `NONE` dropped (`["NONE"]` if nothing is left). See `combine()` in `src/engine.js`.
- **Duplicates** (confirmed by the organizers): same session_id, seq and payload; `received_at` may differ.
- **When a gap timeout fires,** every missing seq up to the lowest buffered seq is given up at once.
- **Numbers are exact at any size.** Integers past 2^53 are parsed as BigInt (`src/num.js`, needs Node 21+; `/info` shows `exact_json_numbers`), so balances, sums and `txn.amount_pct_of_monthly_avg` never round.
- **Strict validation where the statement implies it:** a number written with a fraction or exponent (`5000.0`, `1e3`) is not an integer (`INVALID_FIELD`); timestamps must be exactly `YYYY-MM-DDTHH:MM:SS+06:00`; `received_at` earlier than `ts`, negative day counts / `avg_monthly_out`, and `ref_seq < 1` are impossible values (`INVALID_FIELD`).
- **Timing guards:** START/UPDATE replies and money events wait for a running compile at most 6 s after arrival; chained gap timeouts never hold an event more than 6 s.
