আমি যদি Night Watch project-এর plan phase-এ থাকতাম, তাহলে তোমার ambiguity playbook-এর বাইরে আরও কিছু জিনিস investigate করতাম। তবে একটা বিষয় মাথায় রাখতাম: \*\*এটা production banking system বানানোর competition নয়; grader-এর expected behavior exactly reproduce করাই লক্ষ্য।\*\*



তোমার playbook বেশ comprehensive। বিশেষ করে sequencing, idempotency, ledger, feature semantics, rule compilation এবং concurrency ভালোভাবে cover করা হয়েছে। কিন্তু আমি আরও কয়েকটি জায়গায় চাপ দিতাম।



\## \*\*1. প্রথমে যেগুলো investigate করতাম\*\*







High priority



\*\*A. Grader reverse engineering\*\*







আমি implementation শুরু করার আগে বের করার চেষ্টা করতাম:



\- Grader কি response-এর JSON key order ignore করে?

\- Missing field এবং `null` কি একই হিসেবে বিবেচিত?

\- Integer `100` বনাম float `100.0` কি আলাদা?

\- Extra response fields গ্রহণ করে, নাকি reject করে?

\- Error response-এর `code`, `message`, `details` কতটা strict?

\- HTTP status এবং response body দুটোই কি independently validate করে?

\- `explanation` ছাড়া আর কোন field ungraded?



কারণ playbook-এ response comparison-এর ক্ষেত্রে `explanation` ignore করার কথা বলা আছে। কিন্তু অন্য fields-এর exact comparison সম্পর্কে নিশ্চিত হওয়া জরুরি।



\*\*আমার লক্ষ্য:\*\* grader-এর comparison model সম্পর্কে যতটুকু জানা সম্ভব, আগে জানা।



\## \*\*2. State architecture আরও শক্ত করতাম\*\*







High priority



\*\*B. State transition model\*\*







আমি সরাসরি business logic লিখতাম না। প্রথমে প্রতিটি event-এর state transition diagram বানাতাম।



উদাহরণ:



\*\*Money-out event lifecycle\*\*



Event received



Validation



Invalid\\

\*\*400\*\*



No state change



Valid\\

\*\*Sequence queue\*\*



Rule evaluation



APPROVE



HOLD



DECLINE



Persist response + state transition



এরপর আলাদাভাবে define করতাম:



\- কোন operation atomic?

\- কোন operation rollback করতে হবে?

\- কোন operation একবারের বেশি হতে পারবে না?

\- কোন state immutable?

\- কোন state session end-এর পরও রাখতে হবে?



এতে implementation-এর মাঝখানে logic পরিবর্তনের ঝুঁকি কমবে।



\## \*\*3. Feature engine-এর জন্য differential testing\*\*







High priority



\*\*C. Feature oracle\*\*







তোমার playbook-এ feature computation on-demand করার পরামর্শ আছে। আমি সেটার সঙ্গে আরও একটি layer যোগ করতাম।



প্রতিটি feature-এর জন্য তিনটি implementation-level test:



1\. Hand-calculated expected output।

2\. Randomly generated event history।

3\. Boundary-focused test।



বিশেষ করে:



| Test case                     | কী ধরবে                 |

| ----------------------------- | ----------------------- |

| Exactly window boundary       | Inclusive/exclusive ভুল |

| Same timestamp, different seq | Ordering ভুল            |

| Missing property              | Missing vs zero         |

| Current event included        | Double counting         |

| Multiple event types          | Incorrect filtering     |

| Null previous memo            | Incorrect fallback      |

| Midnight crossing             | Dhaka date calculation  |



\*\*অতিরিক্ত পরীক্ষা:\*\* একই event history-তে events যোগ করার পর পুরোনো feature result পরিবর্তিত হচ্ছে কি না, যেখানে historical result অপরিবর্তিত থাকার কথা।



\## \*\*4. Rule compiler-এ আলাদা validation layer\*\*



\*\*D. Compiler correctness\*\*



আমি compiler-কে চারটি independent stage-এ ভাগ করতাম:



\## \*\*01\*\*



\*\*Lexical interpretation\*\*



Number, string, boolean, null, enum শনাক্ত করা



\## \*\*02\*\*



\*\*Semantic mapping\*\*



English condition থেকে exact fact/operator তৈরি



\## \*\*03\*\*



\*\*Schema validation\*\*



Fact, operator, value type এবং required fields যাচাই



\## \*\*04\*\*



\*\*Execution validation\*\*



Compiled rule চালিয়ে expected truth table যাচাই



আমি আরও পরীক্ষা করতাম:



\- একই English rule বিভিন্নভাবে লেখা হলে compilation equivalent হচ্ছে কি না।

\- `not`, `and`, `or` precedence।

\- Nested conditions।

\- Empty condition।

\- Contradictory condition।

\- Unknown fact।

\- Unicode এবং normalization।

\- একই rule text-এর repeated compilation।



বিশেষভাবে, LLM ব্যবহার করলে compiler-এর output কখনো সরাসরি trust করতাম না।



\## \*\*5. Performance এবং timeout budget\*\*



\*\*E. Worst-case profiling\*\*



তোমার playbook-এ 8-second timeout এবং compilation deadline আছে। কিন্তু শুধু deadline নির্ধারণ যথেষ্ট নয়।



আমি benchmark করতাম:



| Scenario               | পরীক্ষা                  |

| ---------------------- | ------------------------ |

| 30 concurrent requests | একই session              |

| Multiple sessions      | Cross-session contention |

| Long event history     | Feature scan             |

| Large ruleset          | Rule evaluation          |

| Repeated duplicate     | Idempotency lookup       |

| RULES\_UPDATE burst     | Compilation pressure     |



বিশেষ করে P50, P95 এবং P99 latency মাপতাম।



একটা বিষয়: optimization করার আগে correctness baseline তৈরি করতাম। Premature optimization করে feature semantics নষ্ট করার কোনো মানে নেই।



\## \*\*6. Crash recovery এবং deployment\*\*



\*\*F. Failure injection\*\*



এটা আমি playbook-এর তুলনায় আরও বেশি গুরুত্ব দিতাম।



যেসব জায়গায় process crash হতে পারে:



\- Event validation-এর পর।

\- Sequence buffer-এ event ঢোকার পর।

\- Ledger update-এর মাঝখানে।

\- Response store হওয়ার আগে।

\- Hold তৈরি হওয়ার পরে।

\- RULES\_UPDATE compilation-এর সময়।

\- SESSION\_END-এর পর duplicate আসার সময়।



প্রতিটি জায়গায় crash simulate করতাম।



প্রশ্ন হতো: restart হলে একই event আবার এলে double debit বা inconsistent state হবে কি না?



তবে এখানে একটা সতর্কতা: persistent recovery architecture যোগ করার আগে deployment environment এবং competition constraints যাচাই করতাম। অতিরিক্ত infrastructure নিজেই নতুন failure তৈরি করতে পারে।



\## \*\*7. আমি কোন বিষয়গুলোতে সবচেয়ে বেশি সময় দিতাম?\*\*



আমার priority ranking:



| Priority | কাজ                           | গুরুত্ব  |

| -------- | ----------------------------- | -------- |

| 1        | Grader contract investigation | Critical |

| 2        | Multi-rule decision semantics | Critical |

| 3        | Sequence + idempotency model  | Critical |

| 4        | Feature engine oracle tests   | Critical |

| 5        | Rule compiler validation      | High     |

| 6        | Crash recovery                | High     |

| 7        | Performance profiling         | Medium   |

| 8        | Code optimization             | Low      |



\## \*\*8. সবচেয়ে গুরুত্বপূর্ণ: আমি কী করতাম না\*\*



এখানে একটা বড় ফাঁদ আছে।



তোমার playbook-এর Section 9 একদম গুরুত্বপূর্ণ: official rules-এর বাইরে গিয়ে fraud detection improve করার চেষ্টা করলে score কমতে পারে।



তাই আমি করতাম না:



\- নতুন fraud heuristic যোগ।

\- নিজের মতো threshold পরিবর্তন।

\- Real banking convention অনুসরণ করে spec override।

\- Hold expiry যোগ।

\- Extra validation যোগ।

\- Missing data-কে নিজের মতো interpret করা।

\- Spec-এর বাইরে নতুন decline condition তৈরি।



\*\*আমার মূল দর্শন হতো: Better fraud detection নয়, better specification reproduction।\*\*



\## \*\*9. Plan phase-এ আমার শেষ তিনটি deliverable\*\*



Coding শুরু করার আগে আমি তিনটি document তৈরি করতাম:



1\. \*\*Decision Register:\*\* প্রতিটি ambiguity, chosen interpretation, confidence এবং organizer clarification status।

2\. \*\*State Transition Specification:\*\* প্রতিটি event type-এর before/after state এবং side effects।

3\. \*\*Golden Test Suite:\*\* N0 replay + edge cases + concurrency + feature oracle।



এগুলোর মাধ্যমে implementation অনেক বেশি predictable হবে।



আমার মতে, তোমার বর্তমান playbook-এর সবচেয়ে বড় remaining risk হলো \*\*grader contract এবং multi-rule decision semantics\*\*। এগুলো resolve না করে architecture বা optimization-এ বেশি সময় দেওয়া ঠিক হবে না।



night\_watch\_ambiguity\_playbook.md



আমি চাইলে পরবর্তী ধাপে তোমার এই playbook-কে ভিত্তি করে একটা \*\*Night Watch Pre-Implementation Critical Review\*\* তৈরি করতে পারি—যেখানে প্রতিটি সম্ভাব্য failure mode-কে probability, score impact এবং mitigation অনুযায়ী rank করা থাকবে।

