# ParikshaHub

Exam platform for the fictional Saptagiri State Recruitment Board (Algohire take-home): registration and fee
payment, seat allocation, admit cards, answer-sheet ingestion, scoring and normalisation, result
publication, notifications and department integration.

> **Read this first: what is and is not verified.** Everything below was developed and tested on a Windows machine
> **without a container runtime**. The automated tests and scenario runs use real HTTP servers, real SQL
> (an in-process PostgreSQL, PGlite) and in-process stand-ins for the broker, Redis and the object store. **The
> Docker Compose stack has been written and its file checked for consistency, but it has not been started by the
> author.** No scenario has been run at the brief's full scale (9 lakh candidates). The exact status of each item is
> in [docs/solution.md](docs/solution.md#verification-status) and the table below.

## Status

| Scenario | Automated test | What the run proves | Not proven |
|---|---|---|---|
| 1. Payment: gateway timeout, duplicate and late callbacks | `tools/test/payments.test.ts`, runner | no double charge, forged or mis-priced notices rejected, reconciliation, random sequences | against the real container stack |
| 2. Allocation | unit and property tests, `tools/test/scenario-runner.test.ts` | no overfill, one seat each, identical rerun, accessibility met, ground floor and scribe separate | **9 lakh run** (needs ~4 GB; not run) |
| 4. Admit cards, worker killed halfway | `tools/test/cards.test.ts` | no gaps, no duplicates, QR, download | 9 lakh; a real process kill (the kill is a thrown fault, the message is redelivered) |
| 5. Photo change | `tools/test/cards.test.ts` | one card replaced via the urgent lane, old QR rejected | |
| 7. Hub upload interrupted and repeated | `tools/test/evaluation.test.ts` | resume, duplicate batch, damaged files, killed ingest worker, none lost or scored twice | |
| 9. Objections and refunds | `tools/test/objections.test.ts` | each charged once, each upheld refunded exactly once under lost answers and parallel workers | 12,000 objections |
| 10. Key revision, rescoring, normalisation | `tools/test/evaluation.test.ts` | 3 answers changed + 1 dropped: affected sheets rescored under the right key, formula checked by an independent calculation, numbered revisions with explanations | |
| 13. Notifications through a lossy SMS vendor | `tools/test/notifications.test.ts` | everyone reached, only the dropped re-sent via WhatsApp, none twice on a channel, worker killed after accept, 40 departments | 9 lakh in 30 minutes (not achievable through one 100/s SMS line: see docs/operations.md) |
| 3. Centre cancellation | `tools/test/centre-cancellation.test.ts`, `services/exam/test/cancellation.test.ts` | only the cancelled centre's candidates move, nobody else disturbed, cards reissued, old QR invalid, one SMS each, 4,000 random cases against an exhaustive oracle | 900 movers at 9 lakh |
| 6. Admit-card queue under load | `tools/test/cards-scenarios.test.ts` | every request answered with a position while generation is held, positions never worse, everyone ends with a PDF | thousands of concurrent candidates |
| 8. Review queue | `tools/test/evaluation-scenarios.test.ts` | unreadable sheets keyed by people while readable ones are scored; normalisation waits | |
| 11. Scoring worker crash | `tools/test/evaluation-scenarios.test.ts` | killed halfway through a re-score, resumed, nothing scored twice | 3 lakh sheets; a real process kill |
| 12. Result day | `tools/test/evaluation-scenarios.test.ts` | nothing visible before the minute, everyone at it, lookups with the Evaluation API stopped | 20 lakh lookups |
| 14. Corrected revision | `tools/test/late-data-scenarios.test.ts` | wrong shift statistics found and corrected as revision 2, ranks change, revision 1 untouched, every department told, one that was down too | a real day of outage |
| 15. Offline attendance | `tools/test/late-data-scenarios.test.ts` | marks 6 hours late, shuffled and repeated; latest-made wins; absent candidates' sheets held, not scored | |
| 16. Corrupt sheet | `tools/test/evaluation-scenarios.test.ts` | parked, alert raised, nothing behind it blocked, rescan accepted | |
| 17. Event versioning | `tools/test/late-data-scenarios.test.ts`, `packages/shared/test/events.test.ts` | both shapes interleaved, unknown version dead-lettered, nothing blocked | |
| 18. Merit list rebuilt | `tools/test/evaluation-scenarios.test.ts` | wiped and rebuilt from history; identical to the published one | 9 lakh rows |
| Invariant 4 under random sequences | `services/evaluation/test/sheets-property.test.ts` | 150 generated sequences against a model; fails when a bug is planted | |

## Run the stack (needs Docker with Compose)

```
docker compose up --build -d
docker compose logs -f demo-seed        # loads and allocates 5,000 demo applicants, then exits
```

Open **http://localhost:8080** (web interface). Everything is bound to `127.0.0.1`.

| What | URL |
|---|---|
| Web interface | http://localhost:8080 |
| Registration API | http://localhost:3001 |
| Exam API | http://localhost:3002 |
| Evaluation API | http://localhost:3003 |
| Cards API | http://localhost:3004 |
| Public API | http://localhost:3005 |
| Notifications API | http://localhost:3006 |
| Simulators: payment gateway / scanning hub / SMS / WhatsApp / departments | :4001 / :4002 / :4003 / :4004 / :4005 |
| RabbitMQ console | http://localhost:15672 (`parikshahub` / `local-demo-rabbit`) |

**Demo logins** (staff): `POST /api/auth/login` or the web interface's sign-in, role one of `controller`, `board`,
`finance`, `expert`, `hub`, `helpdesk`, `department`; password `local-demo-password`. These are local defaults, not
secrets. A candidate signs in with their applicant ID and date of birth. After demo seeding, look up an applicant
with `GET /api/admin/applicants/summary` or the exam seats list.

Configuration is by environment variables with local defaults in `docker-compose.yml`; copy `.env.example` to `.env`
to override them. A public deployment must override every secret and set `TEST_CONTROLS=0`.

## Tests, scenarios, load test

```
docker compose run --rm tests                                     # all automated tests, no other service needed
docker compose run --rm scenarios 4 --seed 42                     # a scenario against the running stack
docker compose run --rm scenarios 10 --seed 42
docker compose run --rm load-test --target results --users 200 --seconds 20
```

**Load test of result lookups.** The command above runs against the Compose stack and has **not** been run there. A
scaled-down version that needs no containers is `npx tsx tools/bench-lookups.ts` (it publishes real results with scenario 10,
then raises the number of concurrent users step by step). It was run once: about 310 to 380 lookups a second per process,
flattening from about 8 to 32 concurrent users, with latency then growing in proportion to users. The table, the machine, what the
number does and does not mean, and where it struggles are in [docs/operations.md](docs/operations.md#result-lookup-load-test-measured);
the raw output is [docs/load-test-results.json](docs/load-test-results.json).

Scenario numbers: 1 to 18 (all of them). Scenario 12 takes `--stop-scoring` to wait while you stop the Evaluation containers; scenario 17 counts dead letters through RabbitMQ's management API. Each prints a JSON report with every check and its evidence and exits 1 if
any check failed. A report says **"requires 9 lakh"** unless the run was that large. Scenarios assume an empty stack for
their own data: for repeated runs use `docker compose down -v` first.

**Which combinations were tried** (on the in-process stack, `tools/dev-platform.ts` with 300 seeded applicants, the real
runner over HTTP, `--scale 240`, never on Compose): 1, 2, 4 and 7 passed one after another on one stack; 10 passed alone on a
fresh one; 4, 5, 9 and 13 passed one after another on another. **Scenarios 7 and 10 cannot share a stack, in either order**
(10 then 7, 7 then 10, and 2, 4, 7 then 10 all timed out; different seeds make no difference): they check counts over the whole Evaluation database, so the second one waits
for a total that includes the first one's sheets and times out. This is a limit of the scenario checks, not of the platform
(a release is only complete when every sheet in the database is scored, which is the rule). Reset between them:
`docker compose down -v && docker compose up --build -d` (or the same `docker compose` calls with `DEMO_APPLICANTS=0`).
The default `--scale` is 5,000; nothing above 700 was tried.

## Try the web interface without containers

Runs every API, simulator and worker in ONE process on the ports the web app expects, with an in-process database and in-memory broker, object store and clock (the same wiring as the tests). Nothing is kept after it stops. I ran it with about 1.2 GB of free RAM together with a browser, which left about 0.3 GB; it was not measured more precisely.

```powershell
. .\scripts\dev-env.ps1
npx tsx tools/dev-platform.ts          # loads 300 demo applicants, allocates; prints the staff password (test-password)
npm run dev -w @parikshahub/web        # in a second terminal, then open http://localhost:5173
```

Demo candidates are `A1-0000001`, `A1-0000002`, ...; find one's date of birth with a staff token at `GET /api/admin/applicants/A1-0000001` (port 3001). Start card generation with `POST /api/admin/cards/generate` (port 3004) to see admit cards.

## Develop without containers

Tests use an in-process PostgreSQL (PGlite) and in-memory stand-ins, so they need no server and never touch a
PostgreSQL installed on the machine. On Windows, load the project-local cache settings first:

```powershell
. .\scripts\dev-env.ps1
npm ci
npm run typecheck
npm run lint
npm test                      # 70 tests; about 5 minutes with enough free RAM, 15 minutes with 3 workers on 0.6 GB free; run it alone
                              # if it aborts with "out of memory" while little RAM is free: node node_modules\vitest\vitest.mjs run --maxWorkers=3
npx tsx tools/bench-allocation.ts 900000    # allocation speed in memory (needs ~4 GB free)
npx tsx tools/bench-cards.ts 300            # admit-card rendering speed, one process
npm run build:web
```

## Operations

Scaling a worker: `docker compose up -d --scale cards-render-worker=4` (also `exam-allocation-worker`,
`evaluation-ingest-worker`, `evaluation-scoring-worker`, `notifications-worker`). Killing and restarting a worker is
safe: see [docs/operations.md](docs/operations.md) for what each worker does after a crash, how to watch the queues,
back up, run migrations and handle incidents.

Migrations run automatically from one-shot `*-migrate` containers before each service starts, from an empty
database. To make a new one: edit the service's `src/schema.ts`, then
`npx drizzle-kit generate --config services/<name>/drizzle.config.ts --name <what>`.

## Troubleshooting

- A service stays "starting": `docker compose logs <service>`; it waits for PostgreSQL, RabbitMQ, Redis and the
  object store to be healthy.
- `demo-seed` keeps restarting: it needs the registration, exam and notifications APIs healthy; it exits 0 when done.
- A scenario reports "not enough candidates" or conflicts with earlier data: `docker compose down -v` and start again.
- Port already in use: change the left side of the `127.0.0.1:PORT:PORT` mappings in `docker-compose.yml`.
- Windows with little space on C: set Docker's data root to another drive in Docker Desktop settings before the first build.

## Documents

- [Solution: decisions, assumptions, verification status, allocation analysis](docs/solution.md)
- [Events and queues](docs/events.md)
- [HTTP interface (OpenAPI)](docs/openapi.yaml)
- [Operations](docs/operations.md)
- [Requirement-to-test matrix](docs/requirements-matrix.md)

Live URL: **not deployed** (needs a hosting decision and budget approval). Video: not recorded.
