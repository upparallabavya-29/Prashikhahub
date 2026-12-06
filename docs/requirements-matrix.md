# Requirement-to-test matrix

Labels: **unit** pure code; **integration** real HTTP and SQL with in-process broker, Redis and object store;
**simulated** a fault thrown inside the process (redelivery), not a killed process; **container** the Compose stack
(never run). "Gap" means no test.

## Invariants

| # | Invariant | Where it is enforced | Tests | Label | Gap |
|---|---|---|---|---|---|
| 1 | No applicant charged the fee twice; an upheld objection refunded exactly once | one order per applicant; objection order and refund IDs derived; row lock; forward-only state; gateway idempotency | `tools/test/payments.test.ts` (incl. random sequences); `tools/test/objections.test.ts` | integration | real gateway; 12,000 objections |
| 2 | No centre and shift over capacity | allocation counts per cell; verification after each run (also after a cancellation) | `services/exam/test/allocation.test.ts` (random inputs), `cancellation.test.ts` (4,000 random cases), `allocation-flow.test.ts`, scenarios 2 and 3 | unit, integration, property | 9 lakh |
| 3 | One seat each; rerun gives identical result | deterministic ordering; unique seat per applicant | same; "identical rerun" in `allocation-flow.test.ts` | unit, integration | 9 lakh |
| 4 | No sheet lost or scored twice | content-addressed store, `scores` unique (sheet, key), resumable uploads | `tools/test/evaluation.test.ts` (scenario 7); scenario 10 checks scores = sheets + rescored; scenarios 11, 15, 16; **`services/evaluation/test/sheets-property.test.ts` (150 random sequences against a model)** | integration, simulated, property | 3 lakh sheets |
| 5 | Every mark traces to sheet image, key version, normalisation version | `release_results`, `/api/admin/marks/{id}` | scenario 10 (trace check for every candidate) | integration | |
| 6 | Publish only when all scored against the final key; nobody sees early | `scheduleRevision` checks (including held sheets and stale results); Public embargo by clock | scenarios 10, 12 (embargo, simultaneous visibility), 15 (held sheets block publication) | integration | |
| 7 | Corrections are numbered revisions with a reason visible to candidate and departments | `result_revisions`, `revision_explanations`; department notices carry revision, reason, whether a correction and how many results changed | scenarios 10, 13, 14 (revision 1 byte-identical afterwards), 15 (absence after publication is an alert, not an edit), 18 (rebuilt history identical) | integration | |
| 8 | Replaced or withdrawn card or selection invalid everywhere, QR included | version only increases; Public keeps highest version | scenarios 3 (cancelled centre's cards), 5, 4 (QR); `cards.test.ts` | integration | withdrawn selections (no selection feature) |
| 9 | Every candidate notified by at least one channel, none twice on a channel | unique (notification, channel); same vendor key on retry; receipt-based fallback | scenarios 13 (our records and the vendors' counts), 3 (seat changes), 18 (no second notification on rebuild) | integration, simulated | 9 lakh |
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
| 3, 11, 12, 16 | strong | `tools/lib/scenario3.ts`, `scenario11.ts`, `scenario12.ts`, `scenario16.ts`; `tools/test/centre-cancellation.test.ts`, `tools/test/evaluation-scenarios.test.ts` |
| 6, 8 | | `tools/lib/scenario6.ts`, `scenario8.ts`; `tools/test/cards-scenarios.test.ts`, `evaluation-scenarios.test.ts` |
| 14, 15, 17, 18 | outstanding | `tools/lib/scenario14.ts`, `scenario15.ts`, `scenario17.ts`, `scenario18.ts`; `tools/test/late-data-scenarios.test.ts`, `evaluation-scenarios.test.ts`, `packages/shared/test/events.test.ts` |
| Fee waiver (brief: "full waiver for eligible applicants") | `tools/test/registration.test.ts` |
| Card file recovery (lost, damaged, unrecorded files) | `tools/test/cards-recovery.test.ts` |
| Capacity reading explicit and configurable | `services/exam/test/capacity.test.ts` |
| Login and application limits, and trusted-proxy handling | `tools/test/registration.test.ts`, `tools/test/trust-proxy.test.ts` |
| Dead-lettered scan batch | `tools/test/evaluation.test.ts` |
| Hub batch longer than one status answer (more than 500 sheets): the hub keeps asking what is missing | `tools/test/evaluation.test.ts` (520 sheets); scenario 10 also passed at 700 sheets in-process |

## Other requirements

| Requirement | Evidence |
|---|---|
| ≥ 3 services, ≥ 2 worker kinds | six services; workers: allocation, ingest, scoring, render, notifications |
| Five simulators with fault injection | payment gateway (plans, refund faults), scanning hub (break, damage, unreadable), SMS and WhatsApp (rate, drop, fail, delay, duplicate receipts, down), departments (down, slow, refuse); control endpoints need the operator token (`scenario-runner.test.ts`) |
| Retry, back-off, dead letters, back-pressure, priority lanes | `packages/shared/src/topology.ts`, memory broker and RabbitMQ adapter; urgent vs bulk card lanes (scenario 5) |
| Idempotent consumers, versioned events | `consumeOnce`; `applicants.eligible` v1/v2; `allocation-flow.test.ts` (unreadable event dead-lettered); scenario 17 and `packages/shared/test/events.test.ts` |
| Rebuildable read models | Public read model is fed by events only; scenario 18 wipes it and rebuilds it from the Evaluation service's stored history, byte for byte |
| Controllable clock | `/api/admin/clock/advance`; used in scenarios 10, 12, 13, 14, 15 and 18 |
| Department integration | signed notices, per-department secrets, authenticated merit endpoint, rate limit (`scenario-runner.test.ts`, scenarios 10 and 13) |
| One-command start, all services, workers, DBs, broker, object store, simulators, demo data | `docker-compose.yml`; **container: never run** |
| Web interface for the listed screens | `web/`; built; **driven manually in a real browser against the real services in one process** (see docs/solution.md for which screens); no automated browser test; not run on Compose |
| Scaled-down load test of result lookups, with numbers and where it struggles | `tools/loadtest.ts` (generator), `tools/bench-lookups.ts` (publishes results, steps up users); **run once** on the in-process stack: numbers, saturation point and caveats in `docs/operations.md`, raw output `docs/load-test-results.json`; **not run on Compose**; smoke-tested by `tools/test/loadtest.test.ts` |
| Operations document: deployed setup, what scales and breaks first, queue draining, money and marks, monitoring and alerts, rough monthly cost | `docs/operations.md`; the deployed setup is a design only (nothing is deployed) and the cost is an estimate from assumed prices |
| README, solution, events, operations, OpenAPI | `README.md`, `docs/*` |
