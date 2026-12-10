Ei playbook-ta spec-level ambiguity capture korar jonno khub solid—especially feature edge cases, idempotency matrix, ar industry-vs-spec conflict gulo bhalo dhorse. Kintu \*\*plan phase-e\*\* critical eye diye dekhle ekhane kichu \*\*architectural blind spot, cross-section contradiction, ar 48-hour live-ops risk\*\* miss hoye geche, jegulo code lekhar age solve na korle runtime-e Silent Failure ba Cascading Marks Loss hote pare.



Ami hoile plan phase-e nicher 5-ta area niye extra kaaj ar stress-test kortam:



\---



\## 1. Playbook-er Bhetorei Lukiye Thaka Spec Traps (Cross-Section Contradictions)



Playbook-er ekta section-er decision arekta section-er sathe subtle clash korche—egulo code korar age resolve korte hobe:



\* \*\*`seq: 2` jodi `seq: 1` (`SESSION\_START`)-er age ashe:\*\* Section 3-er validation order bolche step 4-e `UNKNOWN\_SESSION` check korte, ar seq reordering step 7-e. Kintu out-of-order stagger jodi `seq: 1` ar `seq: 2`-er moddhe hoy (≤100ms), tahole `seq: 2` age dhuklei tumi `400 UNKNOWN\_SESSION` mere diba! Plan phase-e verify koro: grader ki always `SESSION\_START` ACK paoar por `seq: 2+` pathay, naki unknown session-er jonno short grace wait lagbe?





\* \*\*Failed `SESSION\_START` (422) vs Session Creation:\*\* Section 7.7-e bola ache `SESSION\_START` compile fail holeo porer event-e `facts: {}` hobe. Tar mane `SESSION\_START`-e `422` dileo \*\*session\_id, accounts, opening balances, ar `hold\_capacity\_per\_hour` obosshoi register korte hobe\*\* (just empty/default ruleset niye). Naile porer shob event `UNKNOWN\_SESSION` ba `UNKNOWN\_ACCOUNT` hoye jabe.





\* \*\*Chained Latency vs 8-Second Timeout Math:\*\* Section 1.2-e gap timer 1.5s ar Section 1.7-e compile deadline 6s dhora hoyeche. Bhebe dekho: `seq: 2` lost holo (1.5s wait), `seq: 3` holo `RULES\_UPDATE` (5–6s compile), ar `seq: 4` `t=0` tei eshe buffered ache. Tahole `seq: 4`-er total wait hobe `1.5s + 6s = 7.5s+`—network jitter add holei \*\*8s timeout breach\*\*! R timeout mane grader-er sathe ledger desync. Tai compile internal deadline 6s onek risky; etake \*\*2.5s–3.5s\*\* er bhetore ante hobe.





\* \*\*Python / JSON \& Numeric Precision Traps:\*\*

\* Python-er standard `json.loads` default-e `NaN`, `Infinity`, `-Infinity` accept kore, jodio RFC 8259 JSON-e egulo invalid. Obosshoi `parse\_constant` diye reject korba, naile malformed JSON test fail korbe.

\* Computed float features (jemon `avg\_monthly\_out` theke `pct`) ki exact `float`, `Decimal`, naki rounded? Threshold comparison (`gte 50` vs `49.99999999999999`) ar JSON serialization (`50` vs `50.0`) plan phase-ei lock koro.

\* Server UTC-te thakle Dhaka `+06:00` calendar day ar hour-bucket bug khub common—shob timestamp parsing explicit fixed `+06:00` offset-e lock korte hobe (naive `datetime` completely ban).







\---



\## 2. Rule Compiler: Sabcheye Boro Cascade Risk (14 Marks + Everything Downstream)



Playbook-er Section 8.7 casually bolche: LLM call koro, validate koro, fail hole 1 bar retry, naile `422`. Ekhane 3-ta boro flaw ache:



1\. \*\*False-Positive `422`-er Cascade Damage:\*\* Ekta valid `RULES\_UPDATE` ba `SESSION\_START` jodi LLM latency spike, API 429 rate-limit, ba minor hallucination-er karone `422` hoy, tahole shudhu oi ekta event na—\*\*puro baki raat-er\*\* Facts (18 marks), Rule Engine (14 marks), Ledger (10 marks), ar Taka score ekshathe dhoshe porbe.

2\. \*\*Missing `422` Failure Taxonomy:\*\* Section 10 test 11 bolche intentionally invalid rule pathale `422` dite hobe. Kintu playbook-e kon dhoroner English rule \*legitimately\* `422` (e.g., unknown operator, unparseable garbage, contradictory action, freeze on HOLD) ar kon-ta \*valid tricky phrasing\* (e.g., undefined feature keyword, jeta compile hoye runtime-e missing read korbe!)—ei boundary-ta draw kora hoyni.





3\. \*\*Plan-phase-e ja try kortam:\*\*

\* \*\*Hybrid Compiler (Deterministic First → Multi-Provider LLM Fallback):\*\* RL §1.7-er rule language jodi semi-structured ba templated English hoy, tahole prothome ekta deterministic regex/grammar parser banano (0ms latency, 100% predictable). Shudhu parser na parlei fast LLM-e pathao (2s timeout) → fail hole second provider fallback (e.g., Gemini Flash + Claude Haiku / GPT-4o-mini).

\* \*\*English-to-AST Ambiguity Table:\*\* Code lekhar age boundary phrasing lock koro—"exceeds / over / above" (`gt`) vs "at least" (`gte`), "under / below" (`lt`) vs "at most / up to" (`lte`), "neither A nor B", ar `A and B or C` er precedence.

\* \*\*Prompt Injection \& Semantic Guardrails:\*\* Rule text-er bhetore adversarial instruction thakle ki hobe? Compiler output-e strict AST schema + type-compatibility check (e.g. `contains\_any` only on string fields, numeric operators not on enums) boshao.







\---



\## 3. 48-Hour Live Ops, Crash Recovery \& Observability



Playbook-e persistence-ke "optionally append to a log" bola hoyeche ar shob session RAM-e rakhar kotha bola hoyeche. 48-hour live grading window-te eta khub risky:



\* \*\*SQLite WAL Mode Mandatory Koro (Optional na):\*\* Single async worker hole SQLite WAL mode-e commit <1ms lage. Crash, OOM, cloud VM restart, ba mid-window hotfix deploy korle in-memory state harabe na—startup-e active sessions auto-hydrate hobe.

\* \*\*Memory Leak Prevention (LRU + Disk Spill):\*\* Grader jodi 48 ghontay 5,000 sessions pathay, tahole shob session-er event history + stored response RAM-e rakhle server OOM khabe. `SESSION\_END`-er 10 minute por session RAM theke evict kore SQLite-e rekhe dao—late duplicate ashle disk theke read kore replay dibe.

\* \*\*Observability \& Silent-Bug Alerting:\*\* Structured JSON logging (`session\_id`, `seq`, `queue\_wait\_ms`, `compile\_ms`, `status\_code`, `error\_code`) + Telegram/Discord webhook alert rakho jate kono `5xx`, >4s latency, ba unexpected `422` ashlei 10 second-er moddhe jante paro.

\* \*\*Transport / Socket Layer Hardening:\*\* 30 concurrent cash-outs × multiple parallel sessions ekshathe hit korle reverse proxy (nginx/Caddy/Cloudflare) ba uvicorn-er default `backlog`/keep-alive limit bottleneck korte pare. Plan phase-ei exact deployment stack (VPS vs PaaS, uvicorn flags, `ulimit -n`, TCP keep-alive) benchmark kore lock koro.



\---



\## 4. Architecture \& Verification: Unit Test-er Baire



Playbook-er Section 10 checklist-ta bhalo, kintu oita mainly isolated unit tests. Concurrency, async lock, ar timer-er bug unit test-e dhora pore na.



\* \*\*Functional Core, Imperative Shell Architecture:\*\* Validation, feature calculation, rule AST evaluation, ar ledger math-ke 100% pure synchronous functions rakho (zero async, zero HTTP, zero DB). Reorder buffer, gap timer, per-session lock, in-flight duplicate futures, ar SQLite persistence thakbe outer shell-e. Organizer kono 🔴 flag clarify korle ba bug paile core instantly re-verify kora jabe.

\* \*\*Dumb Synchronous Reference Oracle + Chaos Mock Grader:\*\*

\* Ekta dead-simple, single-threaded offline evaluator lekho (just sorted event list input → expected output).

\* Tarpor ekta \*\*HTTP Chaos Harness\*\* banao je 15-ta interleaved session parallel-e fire korbe—0–100ms random jitter, intentional dropped seqs, 4.5s late stale replays, in-flight duplicates, 30-request concurrent rushes, ar mid-night `RULES\_UPDATE` shoho.

\* Server-er live HTTP responses compare koro dumb oracle-er output-er sathe—field by field. Eita diye race condition ar state-mutation leak 100% dhora porbe.





\* \*\*Synthetic Compiler Benchmark (50+ Rules):\*\* Shudhu N0 diye compiler judge koro na. Plan phase-ei 50-ta nasty English rule (irregular feature names, nested `not`, Bangla/Unicode NFC `contains\_any`, negative priority, allow-list `stop`) ar 15-ta broken `422` rule baniye benchmark banao; target: \*\*100% AST exact match, p99 < 2s\*\*.



\---



\## 5. Plan-Phase Priority Matrix



| Area | Ignore Korle Risk | Concrete Action Before Coding |

| --- | --- | --- |

| \*\*Organizer Clarification\*\* | 🔴 Rule combine policy, `reason\_codes` dedup, `received\_at` mismatch, `seq: 2` before `seq: 1` wrong assumption



&#x20;| Participant Guidelines PDF check + crisp 5-bullet question list ready koro |

| \*\*Rule Compiler Design\*\* | Single LLM spike/error → `422` → puro night-er score wipeout | RL §1.7 audit kore Hybrid (Deterministic + Multi-LLM fallback) + 422 taxonomy fix koro |

| \*\*Timeout Budget\*\* | Gap wait (1.5s) + Compile (6s) > 8s → Ledger desync



&#x20;| Hard budget set koro: Compile ≤ 2.5s, normal event ≤ 200ms, total worst-case ≤ 5s |

| \*\*State \& Ops\*\* | 48h window-te restart/OOM → active nights lost | SQLite WAL + post-`SESSION\_END` RAM eviction + live latency/5xx alerts |

| \*\*Chaos Verification\*\* | Async lock / in-flight duplicate / timer edge-case bug | Dumb offline oracle + real HTTP chaos harness against deployed instance |



Tomar kache ki `RL` (Rule Language) ar `PS` (Problem Statement) file-gulo ache? Oigulo dekhle amra ekhoni check korte parbo Rule Compiler-ta kototuku deterministic parser diye handle kora jabe ar exact `422` boundary-gulo ki.

