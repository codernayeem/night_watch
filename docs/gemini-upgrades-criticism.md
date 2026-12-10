Ekhon baje \*\*8:06 PM BST\*\*, code freeze \*\*9:40 PM\*\*—mane haate exact \*\*94 minutes\*\* ache, ar freeze-er por API-ta redeploy chara \*\*96 ghonta (14 Dec 10 PM porjonto)\*\* live thakte hobe. Ei time math-e `UPGRADES.md`-er timeline (`now → +100 min` + `by 9:00 PM` redeploy) already mathematically impossible hoye geche. Tar cheyeo boro kotha: ei plan-e \*\*4-ta silent spec-breaking bug\*\* ache jeigulo blind implement korle working score ulto kome jabe, ar \*\*96-hour survival-er jonno mandatory infra (B2, B4)\*\*-ke Tier B-te fele rakha hoyeche.



\---



\## 1. `UPGRADES.md`-er Bhetore 4-ta Critical Flaw (Code Korar Age Fix Koro)



\* \*\*A1-er `validateRule` ar Coercion dui-tai Spec Break Korbe:\*\*

\* A1 bolche `validateRule` check korbe feature name catalog-e ache kina, na thakle repair/reject. Kintu Playbook §8.4 explicitly bolche `f.failed\_logins\_15m` ba `f.out\_count\_45m`-er moto \*\*undefined feature compile hote hobe\*\* ar runtime-e `missing` hishebe evaluate hobe—reject kora jabe na!





\* A1 bolche `"60"` → `60` ar `"true"` → `true` coerce korte. Kintu Playbook §8.1-e intentionally type-trap rule ache (e.g., `the string "7000"` vs integer)—blind coercion korle oi test fail korbe.





\* A1 bolche fail hole \*"don't activate, log `COMPILE\_INVALID`"\*. Spec onujayi compilation failure-e \*\*`422 COMPILATION\_FAILED`\*\* return kore previous ruleset rakhite hobe ebong `422` response-ta replay store-e save korte hobe (karon eta seq-er turn ney).









\* \*\*A4 Directly Spec-er Birodhi Kotha Bolche:\*\* A4 bolche same seq + different body ashle \*"if the spec is silent, replay the first answer and log `SEQ\_BODY\_MISMATCH`"\*. Spec silent na—Playbook §2.1 onujayi er exact response holo \*\*`409 PAYLOAD\_MISMATCH`\*\*. Jodi current code replay korche, tahole Idempotency-er 9 mark-er moddhe easy marks loss hocche.





\* \*\*A2-er Execution Selection-e "`AND`-Collapse" Bug Ache:\*\*

\* Protita feature alada alada sweep kore + 50 random event diye probe banale, 3-4 ta condition-er `AND` rule-e \*\*99% probe-ei shob candidate `false` (no-match) return korbe\*\*. Dui-ta completely different wrong rule-er vector `\[F, F, ..., F]` match kore "consensus" dekhabe!





\* Decision vector-e shudhu match/action dekhle `priority`, `stop`, `freeze`, ar `reason\_code`-er difference dhora porbe na—equivalence key-te egulo shob include korte hobe.





\* Ar `N=2/3` parallel LLM call × bursty multi-session traffic = rate-limit (429) storm, jokhon circuit breaker (B2) ekhono built-i na.









\* \*\*A5 Regex Canonicalisation Trap:\*\* `50k`/`lac`/`crore` ar `hours → minutes` replace korar shomoy `"1.5 lakh"`, `"aged 60 or more"` (`60+`), ba rule-er bhetore thaka ID/code mangled howar high risk thake. Shudhu whole-token boundary-te strict regex lagao, ar time unit conversion (hour→min) avoid koro jodi window catalog-e exact minute suffix thake (e.g., `"2 hours"` → `120m` LLM nijei better bujhe).







\---



\## 2. `UPGRADES.md`-er Baire Ami Ja Try Kortam (High-ROI Plan-Phase Additions)



\* \*\*Node.js-Specific Spec Landmines Audit (10 min, Guaranteed Marks):\*\* `node test/compile-eval.js` dekhe bojha jacche stack-ta Node.js/TS. Playbook-e 3-ta JS-killer trap ache jeigulo `UPGRADES.md`-e nei:





\* \*\*Integer-valued float (`15000.0`):\*\* JS-e `JSON.parse('{"amount": 15000.0}')` korle `Number.isInteger(15000.0)` returns `true`, kintu spec/playbook onujayi eta `400 INVALID\_FIELD`. Raw body string-e regex/tokenizer check na thakle fail korbe.





\* \*\*Numbers > $2^{53}$:\*\* Standard `JSON.parse` precision lose kore; BigInt-safe parsing lagbe.





\* \*\*Priority tie-break sorting:\*\* JS-er `localeCompare` codepoint order na (`"R-10"` vs `"R-9"` ulta hoy); plain `a.id < b.id ? -1 : 1` verify koro.









\* \*\*Per-Rule Caching + Cross-Session Compile Coalescing:\*\* A4 shudhu `nightId:seq` in-flight coalesce korche. Kintu `RULES\_UPDATE` ba multiple concurrent nights-e onek rule repeat hoy. \*\*Whole ruleset na, individual rule text\*\* cache koro + `compileInflight: Map<canonicalRuleText, Promise<CompiledRule>>` rakho. Ete `RULES\_UPDATE` latency 70–80% kombe ar LLM 429 risk dramatically kombe.





\* \*\*Satisfying-Assignment Probes (A2 Fix) + <1ms Constant Cross-Check:\*\*

\* A2 korle blind random probe-er bodole candidate AST-gulo theke ekta base \*\*"all-leaves-true" synthetic event\*\* banao, tarpor ekta kore leaf perturb koro (`t-ε`, `t`, `t+ε`, `null`, missing, wrong type). Ete `>` vs `>=` ar `neq` vs `not(eq)` 100% dhora porbe.

\* B1-er noisy match-rate heuristic bad diye \*\*<1ms deterministic cross-check\*\* add koro: compiled AST-er protita number ar quoted string input text-e ache kina (ar ulta-ta). Hallucinated threshold 0ms-e dhora porbe.









\* \*\*96-Hour Survival Stack (B2 + B4-ke Tier A-te Tolo):\*\* 14 Dec 10 PM porjonto 4 din redeploy kora jabe na—mane ekbar container restart, memory leak, ba primary LLM API outage hole puro baki competition zero.





\* \*\*B2 (Failover + Circuit Breaker)\*\* ekhon must-have, especially jodi parallel LLM calls (A2) on koro.





\* \*\*B4 (Append-only Journal/SQLite + Replay)\*\* + \*\*Post-`SESSION\_END` Memory Eviction:\*\* 96 ghontar shob session RAM-e thakle small VM/PaaS OOM khabe. `SESSION\_END`-er 15 min por session RAM theke disk-e spill koro (duplicate ashle disk theke read).

\* \*\*Hard 7.0s Response Watchdog:\*\* Kono compile ba lock wait jodi 7.0s cross kore, 8s grader timeout-er agei clean `422` return koro—naile grader-er sathe ledger permanently desync hobe.





\* \*\*API Billing \& RPM Math Check:\*\* 96 ghontay jodi grader 200+ nights × 15 rules pathay, tahole `N=3` calls-e 9,000+ LLM calls lagte pare. Primary + secondary key-er credit balance ar RPM limit ekhoni verify koro.





\* \*\*Deterministic `explanation`:\*\* Jodi `explanation` field-e LLM call koro, ekhoni bandho kore template-based kore dao—grader oita compare kore na, ar eta memo prompt-injection-er risk-o zero korbe.







\---



\## 3. Realistic 90-Minute Execution Plan (8:06 PM → 9:40 PM Freeze)



Sob kichu eksathe korte gele 9:40 PM-e half-baked code niye atke jaba. Amar priority order hoto eta:



| Window | Action | Keno Priority |

| --- | --- | --- |

| \*\*8:06 – 8:25 PM\*\* | \*\*Spec \& JS Audit + A4 Fix:\*\* `409 PAYLOAD\_MISMATCH` verify, `inflight` coalescing, Node `15000.0` / BigInt / codepoint sort check, per-rule compile cache + in-flight dedup.



&#x20;| Zero-risk guaranteed marks (Idempotency + Validation + Concurrency).



&#x20;|

| \*\*8:25 – 8:55 PM\*\* | \*\*A1 (Fixed) + B2 (Failover):\*\* Structured JSON schema + `"reasoning"` field + semantic validator (undefined `f.\*` allow kore, strict type coercion chara) + 1 repair + \*\*Secondary LLM failover + 7s watchdog\*\*.



&#x20;| Sabcheye boro accuracy + 96-hour uptime insurance.



&#x20;|

| \*\*8:55 – 9:15 PM\*\* | \*\*B4 (Journal/SQLite + Replay + Eviction) + A3 (BM25 Few-Shot):\*\* Crash-recovery + RAM safety; A3 khub choto code (\~30 lines) ar latency 0ms baray.



&#x20;| 4-din live thakar guarantee + free accuracy boost.



&#x20;|

| \*\*9:15 – 9:30 PM\*\* | \*\*Deploy + Full Eval + Chaos Check:\*\* Night 0 (40/40), 48 scenarios, load test, mocked primary-429 failover test, `kill -9` restart test.



&#x20;| Buffer thakbe jodi kichu revert korte hoy. |

| \*\*9:30 – 9:40 PM\*\* | \*\*Freeze Prep:\*\* Final live URL smoke test, commit hash, README credits, submit.



&#x20;| 9:40 PM hard freeze.



&#x20;|



\*\*Cut / Skip tonight:\*\* \*\*A2 (multi-candidate probe voting)\*\*, \*\*A5 (risky Bangla/unit regex)\*\*, \*\*B1\*\*, \*\*B3\*\*—egulo 90 minute-er bhetore properly edge-case test kora risky, ar A2-er `N=2/3` parallel calls 96-hour rate-limit budget ar 6.5s p99 latency-ke threat-e felbe. Shudhu jodi 8:55 PM-er age A1+B2 green hoye jay ar eval-e dekho compile accuracy ekhono <95%, tokhon-i A2 (fixed satisfying-assignment probe shoho) touch koro.



Current deployment-ta kon platform-e cholche (VPS / Railway / Render / Fly) ar primary LLM provider konta? Oita janle 96-hour restart, memory limit, ar 429 failover-er exact bottleneck-ta 2 minute-e check kore deoa jabe.

