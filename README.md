# Night Watch: Byte City Bank Real-Time Rule Engine

**Team: TailorTorch** | RUET CSE Fest 2K27, Byte City AI Hackathon, Mission 01 "Night Watch"

| | |
|---|---|
| Team | TailorTorch |
| Live service (base URL) | `https://tailortorch-nw.algo-oasis.com` |
| Endpoints | `GET /health`, `POST /decide`, `GET /info` |
| Runtime | Node.js 22, zero runtime dependencies, one process |
| Rule compiler | Claude Haiku 5.5 via OpenRouter (Sonnet 5.5 and Opus 5.5 fallbacks) |

One HTTP service that orders each night's events by `seq`, keeps the bank's state (balances, holds, freezes, history), compiles the desk's spoken English rules into exact conditions, and answers every event with the one correct response.

## How it works

```mermaid
flowchart LR
    G[Grader] -->|POST /decide| V[Validate<br/>400 errors]
    V --> S[Sequencer<br/>order, gaps, duplicates, 409s]
    S --> P[Decision pipeline<br/>frozen, funds, rules,<br/>hold capacity, freeze]
    P --> L[Ledger<br/>balances, holds, verdicts]
    L -->|response| G
    S -->|SESSION_START / RULES_UPDATE| C[Rule compiler<br/>outcome parser + LLM consensus]
    C <--> O[(OpenRouter<br/>Claude Haiku 5.5)]
    L --> J[(/app/data<br/>journal + compile cache)]
    J -->|replay on restart| S
```

- **Sequencer:** buffers later seqs, gives up gaps after `gap_timeout_ms` (late copy gets `409 STALE_SEQ`), replays stored answers for duplicates, `409 PAYLOAD_MISMATCH` for a changed payload.
- **Pipeline:** Problem Statement section 10.2 in order; strictest decision wins (DECLINE, HOLD, APPROVE) and `reason_codes` come from the winning decision's rules (organizer clarification).
- **Compiler:** decision, reason, freeze and stop are parsed from the fixed wording; the LLM compiles only the condition, two calls must agree, numbers and quoted strings must appear in the text. Never returns 422 (Rule Language section 1.8).
- **Exact numbers:** integers beyond 2^53 are BigInt, so balances never round.
- **Restart safe:** every answer is journaled; on boot each night is rebuilt exactly.

## Run locally

```bash
npm install               # no runtime dependencies
cp .env.example .env      # set OPEN_ROUTER_API_KEY in .env
npm start                 # http://localhost:8080
```

Check it:

```bash
curl http://localhost:8080/health    # {"status":"ok"}
curl http://localhost:8080/info      # version, sessions, memory, LLM stats
```

Node 22 is recommended (Node 21 or later is needed for exact big-integer parsing). There is no build step.

## Test

```bash
npm test                                      # 48 mechanics scenarios + Night 0 replay (40/40)
BASE_URL=https://your-host npm run replay     # Night 0 replay against a deployed service
COPIES=50 npm run replay                      # 50 nights in parallel (load and isolation)
```

## Deploy (Docker)

```mermaid
flowchart LR
    R[GitHub repo] -->|docker build| I[Image<br/>node:22-alpine]
    I -->|docker run| C[Container<br/>port 8080]
    E[OPEN_ROUTER_API_KEY<br/>secret] --> C
    V[(Volume<br/>/app/data)] <--> C
    C -->|HTTPS| U[Public base URL<br/>/health, /decide]
```

```bash
docker build -t night-watch .
docker run -d --name night-watch --restart unless-stopped \
  -p 8080:8080 \
  -e OPEN_ROUTER_API_KEY=your-key \
  -v nightwatch-data:/app/data \
  night-watch
```

- **Run exactly one instance.** State lives in one process.
- **Mount `/app/data` as a persistent volume.** It holds the per-night journal and the compile cache, so a restart keeps every night.
- **Health check path:** `/health`. Keep the host always on for the 48-hour evaluation window.
- Never commit the API key; set it as a secret on the host.

| Env var | Default | Meaning |
|---|---|---|
| `OPEN_ROUTER_API_KEY` | none | **Required.** OpenRouter key for rule compiling |
| `LLM_MODEL` | `anthropic/claude-haiku-5.5` | Main model |
| `LLM_FALLBACK_MODELS` | `anthropic/claude-sonnet-5.5,anthropic/claude-opus-5.5` | Used if the main model errors |
| `LLM_CONSENSUS` | `2` | Parallel compiles per rule that must agree |
| `PORT` | `8080` | HTTP port |
| `DATA_DIR` | `./data` (`/app/data` in Docker) | Journal and compile cache |
| `DEBUG_TOKEN` | unset | Enables token-protected `/debug/*`; unset means 404 |

## Assumptions

| Topic | Behavior |
|---|---|
| Several matched rules | Strictest decision wins (organizer clarification) |
| `reason_codes` | Only from rules with the winning decision, each once, `NONE` dropped unless alone |
| Duplicates | Same `session_id`, `seq` and payload; `received_at` may differ (organizer clarification) |
| Integers | `5000.0` and `1e3` are `INVALID_FIELD` |
| Timestamps | Exactly `YYYY-MM-DDTHH:MM:SS+06:00` |
| Compile failure | Never 422; the ACK is always the expected answer |

## Repository layout

```
src/server.js     HTTP layer
src/validate.js   400 errors and strict validation
src/engine.js     sessions, sequencer, decision pipeline, ledger, journal replay
src/journal.js    per-night journal for restart recovery
src/features.js   built-in facts and keyword-table features
src/evaluator.js  condition evaluation
src/compiler.js   English to rule compiler
src/prompt.js     compiler system prompt
src/num.js        exact JSON numbers
src/time.js       Dhaka time helpers
test/             scenarios and night replay
```
