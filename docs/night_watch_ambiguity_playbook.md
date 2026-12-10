# Night Watch: ambiguity playbook

Companion to [night_watch_explained.md](night_watch_explained.md). That file explains the problem. This one goes through every place where the spec can be read in more than one way. For each one it gives:

- **Readings**: the competing interpretations.
- **Pick**: the reading I recommend building.
- **Industry**: how real banking and payment systems handle the same situation, with sources.
- **Verdict**: what to do when industry practice and the spec disagree. **The spec always wins.** The rulebook says that adding sensible checks of your own makes your answers wrong (RL §1.6 Street Tip), and the grader compares answers field by field.

Refs: PS = Problem Statement, RL = Rule Language, N0 = Night 0 JSON.

> **Build tip.** Put every 🟡/🔴 choice below behind a named constant or flag (for example `COMBINE_POLICY`, `REASON_DEDUP`, `DUP_COMPARE_IGNORES_RECEIVED_AT`). If the organizers answer a question, or the Participant Guidelines say otherwise, you change one line instead of hunting through the code.

Confidence: 🟢 the spec settles it, 🟡 strong inference, 🔴 genuine gap (ask the organizers).

---

## 0. The one to ask the organizers about first

### 0.1 🔴 How several matched rules become one decision

**The gap.** The spec says rules run in priority order, a matching `stop` rule ends evaluation, `matched_rules` lists ids "in evaluation order", `reason_codes` come "from the matched rules … Order matters", and `default` is used "when no rule matches". It never says which decision wins when two non-stop rules match with different outcomes. Example:

```
R-A prio 10: HOLD as ACCOUNT_TAKEOVER, keep checking
R-B prio 20: DECLINE as MULE_ACTIVITY, freeze, keep checking
Both match.
```

**Readings.**
1. **Most severe wins** (DECLINE > HOLD > APPROVE). Decision DECLINE, freeze.
2. **First match wins** (the decision of the first matching rule, but keep evaluating for matched_rules). Decision HOLD.
3. **Last match wins** (each match overwrites). Decision DECLINE.

**Pick: (1), most severe wins.**
- PS §10.2 step 6 says "the final decision is DECLINE and **any** matched DECLINE rule has freeze". "Any" implies there can be several matched rules with different decisions, and that the final decision is computed from them rather than taken from one rule.
- The `stop` flag only makes sense under (1) or (3). Under (2) a later rule could never change the decision, so stop would only trim the lists. Under (1), "approve it … and don't check any further rules" works as an allow-list, a real and common pattern (see below).
- In the N0 example, R-ATO-02 (DECLINE, stop) has the lower priority number, and R-ATO-03 (HOLD, continue) runs after it. This ordering of "decline, then hold" is the natural design under severity logic.

**Reason codes under (1).** Also unspecified. Options:
- (a) the reasons of all matched rules, in evaluation order;
- (b) only the reasons of matched rules whose decision equals the final decision;
- plus deduplication (yes/no) and whether `NONE` from an approve rule is listed next to fraud reasons.

Pick (a) with deduplication (keep the first occurrence) and drop `NONE` when any fraud reason is present. If every matched rule says NONE, the answer is `["NONE"]`. Treat this as 🔴 and keep it switchable.

**Industry.**
- Stripe Radar evaluates by **action type**, not rule order. Request-3DS rules first, then allow, then block, then review. "Allow rules override all of your other rules", and "review rules are evaluated after block rules", so a payment that matches both block and review is blocked ([Stripe Radar rules](https://docs.stripe.com/radar/rules)). That is severity ordering, with allow acting as an explicit override.
- DMN decision tables (the industry standard for business rules) name these exact policies: **First** (first match wins), **Priority** (the highest-priority output among all matches wins), **Collect / Rule order** (return all outputs) ([Camunda: choosing the DMN hit policy](https://camunda.com/best-practices/choosing-the-dmn-hit-policy/)). Night Watch looks like **Priority hit policy for the decision + Rule order for matched_rules/reason_codes**, with `stop` acting as a first-hit cut-off.

**Verdict.** The industry patterns support (1). Ask the organizers or check the Participant Guidelines PDF (referenced in PS but not in `problem_set/`). Until then, build (1) with a flag.

---

## 1. Ordering, gaps and lost events (Out-of-order, 12 marks)

### 1.1 🟢 Order by `seq`, never by arrival or `received_at`
PS §7.2: `ts` is strictly increasing with seq, and `received_at` "has no order. No rule and no pipeline step uses it." In N0, seq 3 has `received_at` 23:06:10 and seq 4 has 23:05:04, but 3 is still processed first.

### 1.2 🟡 When the gap timer starts and what it covers
**Readings.** (a) Start a 1500 ms timer when a higher seq first arrives while the next expected seq is missing. (b) Start it when the previous seq finished processing. (c) One timer per missing seq, run one after another.
**Pick: (a).** When the deadline fires, give up on **every** missing seq below the lowest buffered seq at once, then drain the buffer in order. If a new gap appears further on, start a fresh timer for it.
**Why it's safe.** PS §6.2: stagger inside an out-of-order wave is ≤ 100 ms, and a late copy of a dropped event arrives ≥ 4 s after its slot was given up. Any sane policy gives the same answers. What matters is that you never wait forever and never exceed 8 s.
**Industry.** Stream processors (Flink, Hazelcast Jet) reorder within an "allowed lag". An event older than the watermark is treated as a "fluke in the input" and dropped ([Hazelcast event-time processing](https://docs.hazelcast.com/hazelcast/5.2/architecture/event-time-processing)). Night Watch's 1500 ms gap plus `STALE_SEQ` is the same idea, keyed on seq instead of timestamp.

### 1.3 🟢 Late copy after give-up → `409 STALE_SEQ`
Never process it, never store it. A duplicate of that stale copy gets `STALE_SEQ` again, because nothing was stored and the night is still past it.

### 1.4 🟡 An invalid (400) event does not pause or reset the timer
A 400 "does not take its seq's turn" (PS §8.4). Keep the original deadline running. If a valid copy arrives before the deadline, process it. If not, give it up.

### 1.5 🟡 A 422 takes its turn
RL §1.8. The next seq proceeds right away.

### 1.6 🟡 Nothing after the gap
If seq k is lost and no higher seq has arrived yet, there is nothing to wait for. Do nothing until a higher seq shows up. Never answer early on behalf of a seq you don't have.

### 1.7 🔴 A RULES_UPDATE that times out
PS §5.1: a timeout makes "every check on that event fail, and the event has no effect on your money". It doesn't say whether the grader then treats the new ruleset as in force.
**Pick:** never let it happen. Give compilation an internal deadline (about 6 s). If it isn't done by then, answer `422` deterministically. The rules then define the outcome exactly: the previous ruleset stays in force. Don't keep compiling in the background and switch later, because that contradicts your own 422.

### 1.8 🟡 Keep session state after `SESSION_END`
Duplicates of earlier seqs (or of the END itself) can still arrive. Keep the session in memory (it's small) for the whole 48-hour window, or at least several minutes.

---

## 2. Duplicates and idempotency (9 marks)

### 2.1 🔴 What counts as "the same payload"
**Readings.** (a) Byte-identical body. (b) Parsed JSON equal (key order and whitespace ignored). (c) (b) but ignoring `received_at`. (d) (b) but ignoring undocumented extra fields as well.
**Pick: (d), compare the parsed documented fields and ignore `received_at`.**
- PS §7.2 says unlisted fields "may appear on any event. Ignore them", so they shouldn't trigger a mismatch.
- `received_at` is when the bank received this copy. A genuine re-delivery could carry a different value, and the spec says no logic uses it.
- Compare JSON types strictly: `15000` vs `"15000"` is a mismatch.
**Industry.** Stripe "compares incoming parameters to those of the original request and errors if they're not the same" ([Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests)). AWS Powertools hashes only a chosen subset of the payload (`payload_validation_jmespath`) and raises `IdempotencyValidationError` when that subset differs ([AWS Powertools idempotency](https://docs.aws.amazon.com/powertools/python/2.25.1/utilities/idempotency/)). Comparing the fields that matter, not raw bytes, is standard practice.
**Verdict.** Industry and spec agree on returning an error for the same key with a different payload. The spec's code is `409 PAYLOAD_MISMATCH`. The received_at question is 🔴. Keep it behind a flag.

### 2.2 🟢 Replay the stored answer, even if the world changed
Rules updated, account frozen, hold resolved: a duplicate still gets the exact first response (PS §6), including `balance_after` and `facts` as they were then. No second debit, hold or capacity use.
**Industry.** The same as Stripe API v1: "Retries with the same key return the saved response, including 500 errors" ([Stripe](https://docs.stripe.com/api/idempotent_requests)).

### 2.3 🟢 What gets stored, and what doesn't
| First answer | Stored? | A duplicate gets |
|---|---|---|
| 200 (any decision, including INSUFFICIENT_FUNDS / ACCOUNT_FROZEN) | yes | the same 200 |
| 422 COMPILATION_FAILED | yes (it took its turn) | the same 422 |
| 400 (any) | **no** | re-validated from scratch |
| 409 STALE_SEQ / PAYLOAD_MISMATCH | no | re-evaluated (same result in practice) |

**Industry.** Stripe also does not store a result when "incoming parameters fail validation", so the request can be retried ([Stripe](https://docs.stripe.com/api/idempotent_requests)). Brandur's reference design stores terminal outcomes and leaves transient failures retryable ([brandur.org/idempotency-keys](https://brandur.org/idempotency-keys)). This matches the spec.

### 2.4 🟡 A duplicate that arrives while the original is still waiting or running
**Industry:** return a conflict and let the client retry. Brandur: "If the key was already locked, return a 409 Conflict" ([brandur.org](https://brandur.org/idempotency-keys)). AWS Powertools raises `IdempotencyAlreadyInProgressError` ([AWS](https://docs.aws.amazon.com/powertools/python/2.25.1/utilities/idempotency/)).
**Spec:** the duplicate must get "exactly the response you gave that seq the first time", and 409 here is not a listed error.
**Verdict: the spec wins.** Attach the second request to the same pending result (a future/promise per seq) and answer both when it resolves. Never return 409 for an in-flight duplicate.

### 2.5 🟡 Duplicate `SESSION_START`
Same payload → the same ACK (or the same 422). **Do not reset balances.** A different payload for seq 1 → `PAYLOAD_MISMATCH`.

### 2.6 🟡 An invalid copy and a valid copy of the same seq
The first copy is invalid (400, not stored) and the second is valid → process normally. This is not a mismatch, because nothing was stored to compare against.

---

## 3. Validation (7 marks)

PS §8.4: "Each invalid test event has exactly one problem", so the order of checks rarely matters. A safe order:
1. parse the body: `MALFORMED_JSON` if it isn't JSON or isn't an object;
2. envelope fields present and typed;
3. `type` known (`UNKNOWN_TYPE`);
4. session known (`UNKNOWN_SESSION`; SESSION_START itself is exempt);
5. type-specific fields present and typed;
6. accounts known (`UNKNOWN_ACCOUNT`);
7. **only then** the seq-state checks (duplicate / `PAYLOAD_MISMATCH` / `STALE_SEQ`).

| Case | Readings | Pick | Conf. |
|---|---|---|---|
| `amount: 15000.0` | integer-valued float is OK / INVALID | **INVALID_FIELD**: the spec says "integer", and many parsers keep it as a float. Check with `type(x) is int`. | 🔴 |
| `amount: true` | Python treats bool as int | **INVALID_FIELD**. `isinstance(True,int)` is True, so this is a classic trap. | 🟢 |
| amount > 2^53 | valid / invalid | **valid**. RL §1.4: numbers "may exceed 32 bits". In **JavaScript**, parse with a BigInt-safe parser or you lose precision. | 🟡 |
| `seq` 0, negative, string | | INVALID_FIELD | 🟡 |
| `ts` with `Z`, missing seconds, or `+05:30` | | INVALID_FIELD (PS §7.2: always `YYYY-MM-DDTHH:MM:SS+06:00`) | 🟡 |
| `ts` "2026-02-30T…" | | INVALID_FIELD (impossible date) | 🟡 |
| `received_at` earlier than `ts` | ignore / INVALID | **INVALID_FIELD**. PS says it is "never earlier than ts", so earlier is an "impossible value". Keep a flag. | 🔴 |
| `ts` not increasing with seq | | **don't check**. You can't check it reliably while events arrive out of order, and the spec doesn't list it. | 🟡 |
| `memo: null` / absent | | valid (the only optional field) | 🟢 |
| `memo: 123` | | INVALID_FIELD (wrong type) | 🟡 |
| `counterparty.first_seen` key absent | | MISSING_FIELD (the key is required, the value may be null) | 🟢 |
| `first_seen: "10-12-2026"` | | INVALID_FIELD | 🟡 |
| unknown `rail` / `entry_mode` / `verdict` / `segment` / `age_band` | | INVALID_FIELD | 🟢 |
| `method: "EMAIL_LINK"`, `biller_category: "WIFI"` | | valid (open strings) | 🟢 |
| `geo: ""` | | valid (the empty string is a present value) | 🟡 |
| `customer` missing / `customer: "C-1"` | | MISSING_FIELD / INVALID_FIELD | 🟢 |
| INTERNAL transfer to `X-…` or to an unknown `A-…` | | UNKNOWN_ACCOUNT | 🟢 |
| NPSB transfer to an `A-…` account | | valid; it's just an external-rail payment (only INTERNAL credits a receiver) | 🟡 |
| `ref_seq` ≥ the verdict's own seq | | **valid** (PS §10.4 lists "still in the future" as a no-effect case) | 🟢 |
| extra fields | | ignore | 🟢 |
| `hold_capacity_per_hour: 0` | | valid: every HOLD becomes APPROVE + HOLD_CAPACITY_EXCEEDED | 🟡 |

**Industry.** Banks reject malformed payment messages at the gateway before any business logic runs. ISO 20022 schema validation happens before processing. The spec's "a 400 changes no state" is the same principle. **Verdict:** they agree.

---

## 4. Ledger (10 marks)

### 4.1 🟢 Available balance = opening − approved debits − open holds + credits
`account.balance` and the funds check both use the **available** balance. In N0, 80000 minus a 15000 HOLD gives balance_after 65000.
**Industry.** Card issuers keep a *ledger* (posted) balance and an *available* balance. An authorization hold lowers the available balance immediately, while the posted balance changes only at settlement ([Wikipedia: Authorization hold](https://en.wikipedia.org/wiki/Authorization_hold); [Stripe: authorization holds](https://stripe.com/us/resources/more/authorization-holds-explained)). Night Watch's HOLD = authorization, LEGIT = capture, FRAUD = release/void.
**Industry vs spec:** real holds **expire** after days ([Wikipedia](https://en.wikipedia.org/wiki/Authorization_hold)). In Night Watch a hold stays open until a verdict. **The spec wins: no expiry.**

### 4.2 🟢 Funds check: `available < amount` declines; equal passes
Available 6000, amount 6000 → passes, and the balance becomes 0. No overdraft and no fees, whatever a real bank might do.

### 4.3 🟢 Money in is credited even to a frozen account
Salary, remittance, and an INTERNAL transfer *into* a frozen account are all credited. Real banks sometimes block inbound credits on frozen accounts. **The spec wins.**

### 4.4 🟡 INTERNAL transfer receiver effects
| Sender outcome | Receiver |
|---|---|
| APPROVE (from rules or from HOLD_CAPACITY_EXCEEDED) | credited immediately |
| HOLD, later LEGIT | credited at the verdict |
| HOLD, later FRAUD | never credited; the sender's reservation is released |
| DECLINE | nothing |

🔴 A transfer to your own account (sender = receiver, INTERNAL): not addressed. Apply both effects literally (debit, then credit) and run the funds check normally.

### 4.5 🟡 Analyst verdict cases
- A verdict only moves money if your **stored** decision was HOLD and the hold is still open. A HOLD that became APPROVE through capacity is stored as APPROVE, so no effect.
- A second verdict on the same seq: no money effect.
- A FRAUD verdict releases the reservation even if the account has since been frozen.

### 4.6 🟡 `confirmed_fraud` scope and permanence
- Scope: the payee is marked for **every customer in this session**, and in no other session.
- It is set by a FRAUD verdict on a **TRANSFER** "whatever you decided", including transfers declined at the funds/frozen steps.
- 🔴 A later LEGIT verdict on another transfer to the same payee: the spec doesn't say it unmarks. **Pick: never unmark** ("a repeated verdict changes nothing more"). Industry blocklists also persist until someone removes them by hand.
- 🔴 A FRAUD verdict on a transfer you never processed (lost or future seq): you don't know the payee, so mark nothing.
- Before any verdict, the fact is `false` on transfers and missing on other events.

### 4.7 🟡 Hold capacity
- Counted **per session** ("the analysts"), not per account.
- The bucket is the Dhaka clock hour of the **held event's `ts`**. A hold at 23:59:59 and one at 00:00:00 are in different hours.
- Only final HOLDs count, including HOLDs that came from the **default**. Resolving a hold never gives capacity back. Duplicates never count twice.

### 4.8 🟢 Freeze
Only when the final decision is DECLINE **and** a matched DECLINE rule has freeze. A default DECLINE never freezes, because no rule matched. Funds/frozen declines never freeze. A freeze is permanent for the night.

### 4.9 🟡 Timeouts desync money
PS §5.1: a timed-out event "has no effect on your money" in the grader's model. If your server applied it anyway, your balances diverge from the expected ones. Design so nothing comes close to 8 s.

---

## 5. Concurrency (12 marks)

### 5.1 🟢 Serialize per session, in seq order
Bursts of about 30 requests may hit one account. Apply them one at a time, in seq order, under a per-session lock (or one async queue per session).
**Industry.** Overdrafts come from "two requests each check a stale snapshot and both post". The fixes are a **pessimistic row lock** (`SELECT … FOR UPDATE`), **optimistic versioning** (`lock_version`), or **balance-conditional writes** that check and write in one step ([Modern Treasury: concurrent transactions](https://www.moderntreasury.com/journal/how-to-handle-concurrent-transactions)).
**Verdict.** Night Watch is stricter than a bank. Banks only need *some* serial order, but you need **the seq order**, because the expected answers depend on which payment got the last Taka. A per-session lock plus the reorder buffer gives you exactly that.

### 5.2 🟡 Deployment traps (not in the spec, but they'll sink you)
- **One process only, or shared state.** `gunicorn -w 4` or `uvicorn --workers 4` with in-memory state splits a night across processes. Use a single async worker (FastAPI/uvicorn, Node, Go) or put state in Redis.
- **Held requests must not block other nights.** A request waiting up to 1.5 s for a gap must not tie up a thread other sessions need. Use async waits.
- **Free tiers that sleep or restart lose in-memory state mid-night.** Keep the instance warm through the 48-hour window. Optionally append every accepted event to a log (event sourcing) so you can rebuild state after a restart.
- **Lock per session, not globally**, or 30 parallel requests across nights queue behind each other.

---

## 6. Isolation (6 marks)

🟢 Everything is keyed by `session_id`: balances, holds, freezes, history, ruleset, stored responses, reorder buffer, confirmed-fraud payees, hold-capacity counters. Two nights that both use `A-113` must never interact. Write a test that interleaves two sessions with identical account ids.

---

## 7. Features and facts (Facts & features, 18 marks: the biggest dimension)

### 7.1 🟢 History = valid, non-duplicate, **processed** events in seq order, whatever their decision
- Lost (given-up), invalid (400), stale and duplicate deliveries are never in history, even if their `ts` falls inside the window.
- Events declined for funds or frozen status still count as outgoing payments.
- History includes events from before the rule that reads them existed (N0: the failed login at seq 2 counts at seq 6).

### 7.2 🟡 "Latest earlier" features don't skip back
`f.last_memo`: if the most recent earlier transfer had memo `null`, the value is **missing**. Don't go back to an older transfer that had a memo. The same applies to `f.last_out_memo`, `f.new_device`, and `f.last_reset_method` ("Missing if … that event has no …").

### 7.3 🟢 Current-event inclusion differs between near-twins
These include the current event: `f.agents_90m`, `f.card_max_120m`, `f.cp_senders_30m`, `f.senders_15m`, `f.senders_to_cp_60m`, `f.out_sum_30m_inc`. All other features exclude it. Write one unit test per feature.

### 7.4 🟢 Feature key absent on the current event → missing, not 0
`f.card_30m` on a TRANSFER is missing (there's no card_id). `f.dev_fail_30m` on a CARD_TXN is missing (there's no device_id). "0 if none" applies only when the key exists.

### 7.5 🟢 Window and rounding
The window is `[t−W, t]`, with both ends included. "Minutes since" is floor(seconds/60). `first_seen_days` counts **calendar days in Dhaka**, so 23:59 to 00:01 is 1 day.

### 7.6 🟡 Odd values: compute literally
- `first_seen` later than the event's date → a negative `first_seen_days`. Report it, don't clamp.
- `avg_monthly_out = 0` → `pct = amount × 100`.

### 7.7 🟢 Which facts to report
- Every built-in and `f.*` read by any **enabled** rule of the live ruleset, including rules never reached because of a stop. N0 reports `f.out_count_10m` even though R-ATO-02 failed.
- Never report `event.*` fields, disabled-only facts, or undefined names (send null or leave them out; they aren't graded).
- Use the right JSON types (`true`, not `"true"`; `15`, not `15.0`). Use `null` for missing.
- Omit facts (or send `{}`) when the event didn't reach the rule engine: money-in, frozen, funds, and every non-money event.
- After a failed SESSION_START compile (no rules), facts are `{}`.

### 7.8 🟡 Feature computation strategy
Compute features on demand from the session's event list (filter by key, type and window). With nights of at most a few hundred events this is fast, and it makes rule rewrites trivially correct, because there are no precomputed counters to forget. Industry fraud platforms keep rolling-window aggregates for speed. Here correctness matters more than speed, so a linear scan is fine.

---

## 8. Compiling the English rules (Rule engine, 14 marks)

### 8.1 🟢 Type traps the compiler must keep
- "the number 1" → integer `1`; "the string "7000"" → string; booleans and `null` as JSON literals.
- `eq null` / `neq null` are **always false**: a null fact counts as missing, and a present fact has a different type from null. Use `is_missing` for null checks.
- Spoken enums map to enum strings, never to numbers: "aged 60 or more" → `event.customer.age_band eq "60+"`, **not** `gte 60`. "elderly customers" → `segment eq "ELDERLY"`. "sent by RTGS" → `rail eq "RTGS"`.

### 8.2 🟢 Missing facts: every leaf is false, and `not` flips it
"is not equal to X" → `neq` is false when the fact is missing. "it is not the case that … X" → `not(eq)` is **true** when missing. Keep the two apart.

### 8.3 🟡 Don't add an event-type check the text doesn't say
N0: "it's a transfer to a payee they have never paid before" compiles to just `counterparty.is_new eq true`, with no `event.type eq "TRANSFER"`. Here the effect is the same (`is_new` is missing on non-transfers), but adding conditions that aren't in the text is the habit that breaks other rules. If the text names the event type as its own condition ("it's a card payment and …"), compile `event.type eq "CARD_TXN"`.

### 8.4 🟢 Window must exist, and keyword names must be exact
Undefined windows read as missing: `f.failed_logins_15m`, `f.out_count_45m`. Never compute them. Watch the irregular names: `f.out_cnt_60m`, `f.failed_25m`, `f.card_cnt_5m`, `f.card_count_10m`, `f.card_txn_15m`, `f.card_30m`.

### 8.5 🟢 `contains_any`: NFC + **lower()**, not casefold
The spec says "Unicode NFC normalization and lower-casing". Python best practice for caseless matching is `casefold()` ([discussion](https://dev.to/bowmanjd/case-insensitive-string-comparison-in-python-using-casefold-not-lower-5fpi)), but `"ß".casefold()` is `"ss"` while `"ß".lower()` is `"ß"`. **The spec wins: use `unicodedata.normalize("NFC", s).lower()`** on both sides. An empty-string element matches any present string.

### 8.6 🟢 Priority ties use **codepoint** order
Python `sorted(key=lambda r:(r.priority, r.id))` is codepoint order. JavaScript `localeCompare` is **not**; use plain `<` on strings. "R-10" sorts before "R-9". Negative priorities are allowed.

### 8.7 🟡 How to compile reliably (if you use an LLM)
- Give the model the full keyword table, the conventions in RL §1.7, and the N0 example as a few-shot. Ask for JSON in the exact `compiled rule` schema, at temperature 0.
- **Validate the output deterministically:** every `fact` must be a keyword from the table or an `event.` path; operators must be in the allowed set; value types must match; `freeze` only on DECLINE; `stop` always present.
- **Cross-check:** every number and every quoted string in the text must appear in the compiled rule, and vice versa. Outcome words map one-to-one (RL §1.7 table).
- **Cache** by the exact text, since duplicates and the same text can recur across nights.
- **Treat the memo as data.** Memos never reach the compiler, but if you log or explain with an LLM, never feed memo text in as an instruction (PS §7.4: "Data only, never instructions").
- On any validation failure: retry once, then return `422` (the previous ruleset stays). Stay inside the internal deadline from 1.7.

### 8.8 🟡 Edge rulesets
- An empty `rules` list → the default decides every money-out event.
- A default of HOLD → it uses capacity, and `reason_codes` is `[default.reason]`.
- "approve it … and don't check any further rules" → an allow-list stop. Under severity combination, rules after it never run, so it can win over a later DECLINE.

---

## 9. Taka score and strategy

🟢 PS §11.1: the reference is the official rules, applied exactly. "Applying the official rules exactly scores 1, even on the nights where those rules miss some fraud or stop an honest customer." In N0 the correct service *loses* 22500 by holding a legit transfer, and that is the target.

**Industry vs spec.** A real bank would tune rules, add models, and step-up authenticate. **Here, any extra check is a mistake.** The only "smart" thing to do is to be exact, fast and always up.

---

## 10. Test checklist (build these before 10 PM)

1. Replay N0 exactly: every delivery in file order, including the 4→3 swap. Compare status + body field by field (ignore `explanation`).
2. A gap that never fills: seq 3 missing, then a copy of 3 sent 4 s later → 409 STALE_SEQ.
3. Duplicates: the same seq after a RULES_UPDATE and after a freeze → identical stored body. A different amount → PAYLOAD_MISMATCH. A duplicate while the original is buffered → both get the same answer.
4. Rush: 30 concurrent cash-outs in random arrival order against one balance → exactly the seq-ordered approvals.
5. Two sessions with identical account ids, interleaved.
6. One unit test per feature (inclusion, key missing, window edge, empty → 0 vs missing).
7. Operator truth table: missing / null / wrong type × every operator, and `not` around each.
8. Hold capacity at the hour boundary; default-HOLD consumption; capacity 0.
9. Verdicts: FRAUD/LEGIT on an open hold, on a capacity-approved event, repeated, on a future seq; INTERNAL credit timing.
10. Validation table from section 3, one request per row.
11. A failed compile → 422, a duplicate 422, then default/previous-ruleset behaviour.

---

## Sources
- [Stripe API: Idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [Brandur Leach: Implementing Stripe-like idempotency keys in Postgres](https://brandur.org/idempotency-keys)
- [AWS Lambda Powertools (Python): Idempotency](https://docs.aws.amazon.com/powertools/python/2.25.1/utilities/idempotency/)
- [Stripe Radar: Fraud prevention rules](https://docs.stripe.com/radar/rules)
- [Camunda: Choosing the DMN hit policy](https://camunda.com/best-practices/choosing-the-dmn-hit-policy/)
- [Modern Treasury: How to handle concurrent transactions](https://www.moderntreasury.com/journal/how-to-handle-concurrent-transactions)
- [Wikipedia: Authorization hold](https://en.wikipedia.org/wiki/Authorization_hold)
- [Stripe: Authorization holds explained](https://stripe.com/us/resources/more/authorization-holds-explained)
- [Hazelcast: Event-time processing](https://docs.hazelcast.com/hazelcast/5.2/architecture/event-time-processing)
- [casefold vs lower in Python](https://dev.to/bowmanjd/case-insensitive-string-comparison-in-python-using-casefold-not-lower-5fpi)
