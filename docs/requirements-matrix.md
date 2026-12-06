# Requirement-to-test matrix

Labels: **unit** pure code; **integration** real HTTP and SQL with in-process broker, Redis and object store;
**simulated** a fault thrown inside the process (redelivery), not a killed process; **container** the Compose stack
(never run). "Gap" means no test.

## Invariants

| # | Invariant | Where it is enforced | Tests | Label | Gap |
|---|---|---|---|---|---|
| 1 | No applicant charged the fee twice; an upheld objection refunded exactly once | one order per applicant; objection order and refund IDs derived; row lock; forward-only state; gateway idempotency | `tools/test/payments.test.ts` (incl. random sequences); `tools/test/objections.test.ts` | integration | real gateway; 12,000 objections |
| 2 | No centre and shift over capacity | allocation counts per cell; verification after each run | `services/exam/test/allocation.test.ts` (random inputs), `allocation-flow.test.ts`, scenario 2 | unit, integration | 9 lakh |
| 3 | One seat each; rerun gives identical result | deterministic ordering; unique seat per applicant | same; "identical rerun" in `allocation-flow.test.ts` | unit, integration | 9 lakh |
| 4 | No sheet lost or scored twice | content-addressed store, `scores` unique (sheet, key), resumable uploads | `tools/test/evaluation.test.ts` (scenario 7); scenario 10 checks scores = sheets + rescored | integration, simulated | 3 lakh-sheet crash (scenario 11) |
| 5 | Every mark traces to sheet image, key version, normalisation version | `release_results`, `/api/admin/marks/{id}` | scenario 10 (trace check for every candidate) | integration | |
| 6 | Publish only when all scored against the final key; nobody sees early | `scheduleRevision` checks; Public embargo by clock | scenario 10 (refusals, embargo before the minute) | integration | |
| 7 | Corrections are numbered revisions with a reason visible to candidate and departments | `result_revisions`, `revision_explanations`; department notices carry revision and reason | scenario 10 (explanations, history), scenario 13 (notices) | integration | |
| 8 | Replaced or withdrawn card or selection invalid everywhere, QR included | version only increases; Public keeps highest version | scenario 5; scenario 4 (QR); `cards.test.ts` | integration | withdrawn selections (no selection feature) |
| 9 | Every candidate notified by at least one channel, none twice on a channel | unique (notification, channel); same vendor key on retry; receipt-based fallback | scenario 13 (our records and the vendors' counts) | integration, simulated | 9 lakh |
| 10 | No one sees another's personal details, photo or sheet | candidate tokens carry the applicant ID; public views mask; wrong date looks like unknown | `payments.test.ts` (isolation), scenario 4 (own card only), `scenario-runner.test.ts` (unauthenticated calls refused) | integration | broader authorisation tests per endpoint |

## Scenarios

| # | Required | Evidence |
|---|---|---|
| 1 | minimum | `payments.test.ts`, `scenario-runner.test.ts`, `tools/lib/scenario1.ts` |
| 2 | minimum | `allocation*.test.ts`, `report.test.ts`, `tools/lib/scenario2.ts`; **9 lakh not run** |
| 4 | minimum | `tools/test/cards.test.ts`, `tools/lib/scenario4.ts` |
| 7 | minimum | `tools/test/evaluation.test.ts`, `tools/lib/scenario7.ts` |
| 10 | minimum | `tools/test/evaluation.test.ts`, `tools/lib/scenario10.ts`, `services/evaluation/test/scoring.test.ts` |
| 5, 9, 13 | strong | `cards.test.ts`, `objections.test.ts`, `notifications.test.ts` |
| 12 | strong | partly in scenarios 10 and 13 |
| Fee waiver (brief: "full waiver for eligible applicants") | `tools/test/registration.test.ts` |
| Card file recovery (lost, damaged, unrecorded files) | `tools/test/cards-recovery.test.ts` |
| Capacity reading explicit and configurable | `services/exam/test/capacity.test.ts` |
| Login and application limits, and trusted-proxy handling | `tools/test/registration.test.ts`, `tools/test/trust-proxy.test.ts` |
| Dead-lettered scan batch | `tools/test/evaluation.test.ts` |
| Hub batch longer than one status answer (more than 500 sheets): the hub keeps asking what is missing | `tools/test/evaluation.test.ts` (520 sheets); scenario 10 also passed at 700 sheets in-process |
| 3, 6, 8, 11, 14-18 | | not implemented |

## Other requirements

| Requirement | Evidence |
|---|---|
| ≥ 3 services, ≥ 2 worker kinds | six services; workers: allocation, ingest, scoring, render, notifications |
| Five simulators with fault injection | payment gateway (plans, refund faults), scanning hub (break, damage, unreadable), SMS and WhatsApp (rate, drop, fail, delay, duplicate receipts, down), departments (down, slow, refuse); control endpoints need the operator token (`scenario-runner.test.ts`) |
| Retry, back-off, dead letters, back-pressure, priority lanes | `packages/shared/src/topology.ts`, memory broker and RabbitMQ adapter; urgent vs bulk card lanes (scenario 5) |
| Idempotent consumers, versioned events | `consumeOnce`; `applicants.eligible` v1/v2; `allocation-flow.test.ts` (unreadable event dead-lettered) |
| Rebuildable read models | Public read model is fed by events only; **rebuild from history is not tested** |
| Controllable clock | `/api/admin/clock/advance`; used in scenarios 10 and 13 |
| Department integration | signed notices, per-department secrets, authenticated merit endpoint, rate limit (`scenario-runner.test.ts`, scenarios 10 and 13) |
| One-command start, all services, workers, DBs, broker, object store, simulators, demo data | `docker-compose.yml`; **container: never run** |
| Web interface for the listed screens | `web/`; built; **driven manually in a real browser against the real services in one process** (see docs/solution.md for which screens); no automated browser test; not run on Compose |
| Scaled-down load test of result lookups, with numbers and where it struggles | `tools/loadtest.ts` (generator), `tools/bench-lookups.ts` (publishes results, steps up users); **run once** on the in-process stack: numbers, saturation point and caveats in `docs/operations.md`, raw output `docs/load-test-results.json`; **not run on Compose**; smoke-tested by `tools/test/loadtest.test.ts` |
| Operations document: deployed setup, what scales and breaks first, queue draining, money and marks, monitoring and alerts, rough monthly cost | `docs/operations.md`; the deployed setup is a design only (nothing is deployed) and the cost is an estimate from assumed prices |
| README, solution, events, operations, OpenAPI | `README.md`, `docs/*` |
