# UPGRADES.md: winning patterns from similar systems, adapted to our rule-compiling fraud engine

> For Claude Code. Read this whole file first, then work through **Tier A in order**.
> Context: the service is deployed and healthy. Deadline 10:00 PM BST. **Code freeze 9:40 PM.**
> After 10:00 PM the deployment must not change (that would score 0). The API must stay up until 14 Dec, 10 PM.

## 0. Ground rules for every upgrade (non-negotiable)

1. **Never regress what works.** Before and after each upgrade, run the full suite (48 scenarios,
   Night 0 40/40, the load test). Any regression → revert that upgrade.
2. **Every upgrade sits behind an env flag** (`UPG_<NAME>=1`). The default stays at current behaviour until
   the eval proves a gain. Then flip the default and redeploy.
3. **Measure, don't guess.** Each upgrade lists an acceptance test. No test → don't ship it.
4. **Latency budget is sacred**: compile p99 must stay well under 6.5 s (target < 4 s), and the reply is always < 8 s.
5. **One redeploy per tier**, not one per change. Batch, test, then deploy.
6. **No hard-coded answers** (Rule 6.2). Caches may only be filled by the real compiler at runtime.
7. Update the README "AI tools / approach" section to credit any technique you adopt.

---

## Where these ideas come from (why they transfer)

| Our component | Closest solved problem | What the winners do |
|---|---|---|
| NL rule → JSON rule compiler | **Text-to-SQL (BIRD benchmark)**: NL → executable program, judged by *execution* result | Generate several candidates, **execute** them, select by behaviour (self-consistency / tournament selection), use similar examples as few-shot, validate and repair |
| Compiled-rule correctness | **DSL generation with layered constraints** (ATLAS/PRISM, grammar masking) | Syntactic constraint (schema) → semantic validation (types, catalog) → feedback-driven repair |
| Rule ordering / actions | **Stripe Radar** rules engine | Action-class precedence, short-circuiting, **backtesting a rule** on past traffic before enabling it; Stripe also translates natural language into rule syntax with AI |
| Duplicates / seq replay | **Stripe idempotency keys** | Store the first response; replays return it; a request still **in flight** is never executed twice |

Sources (for the README credits):
- CHASE-SQL (ICLR 2025): https://arxiv.org/abs/2410.01943
- Agentar-Scale-SQL (BIRD #1): https://arxiv.org/abs/2509.24403
- ReViSQL (execution-based reconciliation + majority voting): https://arxiv.org/abs/2603.20004
- ATLAS/PRISM layered constraints + repair: https://arxiv.org/abs/2510.25890
- Grammar masking for DSL validity: https://arxiv.org/abs/2407.06146
- Stripe Radar rules reference: https://docs.stripe.com/radar/rules/reference
- Stripe idempotent requests: https://docs.stripe.com/api/idempotent_requests

---

## Tier A: do now (high gain, low risk, ~90 min total)

### A1. Layered validation + one repair round (from ATLAS / grammar-masking work)
**Idea.** Winners never trust raw LLM output. Layer 1: syntax (JSON schema). Layer 2: semantics (does it
reference real features, with valid operators and correctly-typed constants?). Then repair with the error message.

**Implement.**
- Use the provider's structured-output / JSON-schema mode if available (cuts syntax errors to ~0).
- Put a short `"reasoning"` string field BEFORE the rule fields in the schema. Research on constrained decoding
  shows that strict constraints can hurt reasoning, so let the model think briefly inside the schema. Cap it at about 40 words for latency.
- `validateRule(rule, catalog)` checks:
  feature/built-in name exists; operator allowed for that feature's type; constant type matches
  (coerce `"60"`→`60` only for numeric features, `"true"`→`true` only for boolean); `in`/`not_in` values are an array of the
  right type; `contains_any` targets a string feature; thresholds are finite numbers; `priority`/`stop`/`action`/`freeze`
  fields are valid enum values.
- On failure: ONE repair call with the original text + bad JSON + the exact validator errors. Still invalid → don't activate, log `COMPILE_INVALID`.

**Accept when:** unit tests cover each coercion and each rejection, and compile-eval accuracy is ≥ the current value.

### A2. Execution-based candidate selection, replacing text-level two-call agreement (from BIRD winners)
**Idea.** In CHASE-SQL, self-consistency beat a single query by ~6 points, and the oracle upper bound was ~20 points
higher. **Selection by execution behaviour** is where the gains are. Two programs that *look* different but
*behave* the same are equivalent. Two programs that look the same can't be compared with confidence.

**Implement.**
- Build a **probe set** once per rule from the feature catalog: for every feature the candidate reads, generate
  events at `threshold-ε`, `threshold`, `threshold+ε`, a missing key, null, the wrong JSON type, an empty string, and Bangla/upper-case strings
  for `contains_any`. Add 50 random events. That's typically 60 to 200 probes, all in-memory and computed in milliseconds.
- Generate **N candidates in parallel** (N=2 by default, N=3 if rate limits allow), with *diverse* prompts (for example: one plain,
  one with few-shot examples from A3). Validate each with A1.
- Execute every valid candidate on the probe set → a decision vector. **Cluster identical vectors. Pick the largest
  cluster.** Tie-break: the candidate whose validator needed no repair, then the shorter rule.
- If all candidates disagree and there's time budget left: one extra candidate as the tiebreaker vote. Otherwise take
  the candidate from the best-performing prompt in the eval.

**Accept when:** compile-eval accuracy improves (measure it as *execution accuracy* on probes vs the gold compiled
rule, not string equality) AND compile p99 stays < 4 s with N parallel calls.
**Kill switch:** `UPG_EXEC_SELECT=0` falls back to the current two-call logic.

### A3. Retrieved few-shot examples (CHASE-SQL "instance-aware examples", Agentar's example store)
**Idea.** Show the model the most similar solved examples, not a fixed list.

**Implement.**
- An example bank = our desk-style rules (and their paraphrases from the stress set) paired with VERIFIED compiled JSON.
  Only include pairs that passed the eval. Never include hidden-test text.
- At compile time, pick the top 3 by token-overlap / BM25 on the normalised rule text. No vector DB is needed.
- Keep the prompt short: retrieved examples replace, not add to, any static examples.

**Accept when:** paraphrase stress-set accuracy improves with no latency regression.

### A4. In-flight duplicate coalescing (Stripe idempotency pattern)
**Idea.** Stripe stores the first response per key and returns it for retries. A request that is *still in progress*
is never executed twice. Our risk: a duplicate seq arrives **while the original is waiting up to 6.5 s for a compile**.

**Implement / verify.**
- Keep `inflight: Map<nightId:seq, Promise<Response>>`. A duplicate arriving during processing `await`s the same promise
  and returns the identical body and status. Once the original completes, move the result to the replay store.
- Decide what happens with the **same seq but a different body**: follow the spec. If the spec is silent, replay the first answer
  (current behaviour) and log `SEQ_BODY_MISMATCH`.

**Accept when:** a test fires the original + 3 duplicates concurrently while the compile is artificially delayed by 5 s,
all 4 responses are byte-identical, the state changes exactly once, and holds/credits are applied once.

### A5. Canonicalise rule text before caching and prompting (BD-specific)
**Idea.** Hidden nights rephrase rules. Cheap deterministic normalisation raises cache hits and helps the model.

**Implement.** NFC; collapse whitespace; lower-case outside quoted literals; Bangla digits `০১২৩৪৫৬৭৮৯` → `0-9`;
`Tk`/`৳`/`BDT`/`taka` → one token; `50k`/`50 thousand`/`50,000`/`৫০,০০০` → `50000`; `lac`/`lakh`/`লাখ` → ×100000;
`crore`/`কোটি` → ×10000000; `mins`/`minutes`/`মিনিট` → minutes, and hours to minutes only if our DSL uses minutes.
Use the canonical text as the **cache key**, and include both the original and the canonical text in the prompt.

**Accept when:** unit tests for every conversion pass, and the paraphrase set shows more cache hits with no accuracy loss.
**Careful:** never canonicalise inside quoted string literals that a `contains_any` rule must match.

---

## Tier B: if Tier A is green before 9:00 PM

### B1. Rule backtest on the probe set (Stripe Radar backtesting)
Stripe shows how a new rule *would have* matched historical payments before you enable it. Our version: after selection,
compute the match rate on the probe set plus the events seen so far in the current night.
- If the match rate is 0% on boundary probes designed to trigger it, or 100% on probes designed not to, flag it as
  `SUSPECT_RULE` and trigger one recompile if there's time budget.
- Never block activation on this. It's a signal, not a gate.

### B2. Provider failover with a circuit breaker
Primary provider → on 429 / 5xx / timeout → secondary provider, with the same validator and selection. Open the breaker
for 60 s after 3 consecutive failures so we don't burn the latency budget. Log every failover.
**Accept:** a test with the primary mocked to return 429 still compiles within the budget.

### B3. Deterministic fallback compiler for the most common phrasings
Regex/template patterns covering the desk-style rule shapes (amount threshold, velocity count in window, new device,
new payee, contains keyword, time-of-day). Used **only** when every LLM path fails. Validated by A1 like any other candidate.
**Accept:** covers ≥ 50% of the desk-style rules exactly. It's never used when the LLM path succeeds.

### B4. Journal + replay on restart
Append-only JSONL of accepted requests and their responses. Replay on boot. Prune with the same retention as the feature
windows. **Accept:** kill -9 mid-night, restart, and the remaining events plus duplicate replays answer identically to the uninterrupted run.

---

## Tier C: NOT tonight (high risk or needs training)
- A fine-tuned selector model (CHASE-SQL / Agentar) needs training data and time.
- True grammar-constrained decoding with a local model: a new infra dependency and latency risk.
- An ML fraud score blended into decisions: the spec decides outcomes from rules. Adding ML would break exact-match tests.
- Changing `combine()` semantics without evidence. Stripe Radar precedent: action classes have precedence (allow
  short-circuits block/review, and block skips review). Only switch if a public example or organiser answer supports it.
  Keep it behind a config flag.

---

## Eval protocol (do this before AND after each tier)
1. `node test/compile-eval.js`: report **execution accuracy** (behaviour on probes vs gold) per rule, plus p50/p95/p99 latency and tokens.
2. Paraphrase stress set: each desk rule × 4 phrasings (formal, terse, Banglish, numbers in words/Bangla digits).
3. Full scenario suite + Night 0 + load test against the **deployed URL**.
4. Record the results in `EVAL_LOG.md` (time, flags, accuracy, p99). Flip a flag's default only if it wins on accuracy without breaking p99.

## Timeline from now
| Time | Work |
|---|---|
| now → +20 min | A4 (correctness risk, quick) + A5 |
| +20 → +60 min | A1 |
| +60 → +100 min | A2 + A3, eval, flip flags that win |
| by 9:00 PM | redeploy, run full tests on the URL |
| 9:00 → 9:30 PM | Tier B only if everything is green |
| 9:40 PM | **freeze**, final URL test, commit hash, README credits, submit |
