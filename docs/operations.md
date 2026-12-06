# Operations

## What has and has not been verified

| Item | State |
|---|---|
| Code, type check, lint, unit/integration/scenario tests | Run on a Windows machine with Node 24. Tests use real HTTP servers and real SQL (PGlite, in process); broker, Redis flags/clock/cache and object store are **in-memory stand-ins** |
| `docker-compose.yml`, `Dockerfile`, `docker/postgres/init.sh` | Written; the YAML parses and every `depends_on` points at a defined service. **Never started**: no container runtime was available |
| RabbitMQ, Redis, S3 integration code | Written (`packages/shared/src/broker-rabbit.ts`, `flags.ts`, `cache.ts`, `objectstore.ts`); **not run against the real servers** |
| Object store image | Compose uses SeaweedFS `chrislusf/seaweedfs:4.00`. MinIO's community image was replaced because it could no longer be pulled anonymously (Docker Hub: no such repository; quay.io: HTTP 401). SeaweedFS was chosen by reading its 4.00 source: it serves every S3 call our client makes (create and head bucket, put, get, head, list v2), accepts the access key and secret from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, and answers `/healthz`. **Never started**, so its command line and health check are untested |
| Result-lookup load test | **Run** once (section "Result-lookup load test"); in-process stack only, not the Compose stack |
| Real process kill and restart | The workers exit with code 137 at a fault point (`crashPoint`) and are restarted by Compose (`restart: unless-stopped`). In tests the kill is a thrown fault and the message is redelivered. The real kill was **not exercised** |
| 9 lakh candidates | **Not run.** The machine has little free memory and no spare compute. Full-scale runs need the stack on a machine with a container runtime and about 8 GB free |
| Public URL | None |
| Web interface | Driven in a real browser against the real services in one process (`tools/dev-platform.ts`), not against the Compose stack. See `docs/solution.md` for exactly which screens |

## Start, stop, health

```
docker compose up --build -d            # start everything, in dependency order
docker compose ps                       # health
docker compose stop && docker compose start     # stop and start again; nothing is lost
docker compose down                     # remove containers, keep data
docker compose down -v                  # also delete all data (databases, queue, objects)
```

Health: every API answers `GET /health/ready` (database reachable) and `GET /health/live` on its port (see README). The
simulators answer `/health/ready`. Workers have no port; check `docker compose logs <worker>` for "ready", and the progress
endpoints below.

## What runs

| Service | Role | Own data | Talks to |
|---|---|---|---|
| registration-api | applications, fee payments, objections, photo, candidate login | `registration_db`, object store (photos) | payment gateway; publishes `applicants.eligible`, `applicant.photo-updated` |
| exam-api, exam-allocation-worker | capacity, allocation runs, seats | `exam_db` | consumes `applicants.eligible`, `allocation.requested`; publishes `allocation.seats` |
| cards-api, cards-render-worker | admit cards (PDF), two lanes: bulk and urgent | `cards_db`, object store | consumes seats, photos; publishes `admitcards.ready`, `admitcard.invalidated` |
| evaluation-api, evaluation-ingest-worker, evaluation-scoring-worker | keys, sheet ingestion, scoring, normalisation, revisions | `evaluation_db`, object store (scans) | consumes subjects, `scans.batch-uploaded`, `scoring.requested`; publishes `results.revision-published` |
| public-api | read models: QR check, result lookup, department merit list | `public_db`, Redis cache | consumes card and result events only |
| notifications-api, notifications-worker | result notifications (SMS, WhatsApp fallback), department notices | `notifications_db` | SMS, WhatsApp and department endpoints |
| web | the interface; nginx forwards `/svc/<service>/` to the APIs | none | |
| postgres, rabbitmq, redis, objectstore | infrastructure | | |
| payment-gateway, scanning-hub, sms-vendor, whatsapp-vendor, department-sim | simulators | memory | |

No service reads another's database; they share only events (RabbitMQ) and HTTP.

## Scaling

- APIs are stateless: `docker compose up -d --scale public-api=3` needs a load balancer in front and a published port
  change; the Public API is the one that must scale for result day (it serves only from its own read model and a Redis cache).
- Workers: `--scale cards-render-worker=N`, `evaluation-scoring-worker=N`, `evaluation-ingest-worker=N`,
  `notifications-worker=N`. Each takes messages from a shared queue or claims rows with `FOR UPDATE SKIP LOCKED`, so extra
  copies never do the same work twice. Extra `exam-allocation-worker` copies are standbys: one run is not split.
- Back-pressure: each queue has a `prefetch` limit (`packages/shared/src/topology.ts`); a bulk lane can be paused by hand
  without losing anything: `POST /api/admin/cards/lanes/bulk {"paused":true}`,
  `POST /api/admin/notifications/lanes/sms {"paused":true}`.

## What each worker does after a crash

| Worker | State it keeps outside memory | After a restart |
|---|---|---|
| any publisher | transactional outbox in its own database | unsent events are published again; consumers drop repeats (inbox) |
| exam-allocation-worker | the run row; seats written with the run; `seat_publications` cursor | an unfinished announcement is resumed by a sweeper every 10 s; an unfinished run is repeated from the same input and gives the same result |
| cards-render-worker | `desired_version`/`ready_version` per card | cards still pending are rendered; a card already made is skipped (content-addressed object key, identical bytes) |
| evaluation-ingest-worker | per-sheet outcomes | repeated batch message re-reads outcomes; no sheet is recorded twice |
| evaluation-scoring-worker | one score row per (sheet, key version) | scoring skips what is already scored; a worker killed halfway through a re-score resumes with the rest (scenario 11) |
| attendance (exam API and the evaluation subjects consumer) | every mark as reported; the believed state per candidate | a repeated or reordered delivery changes nothing: the mark made last wins |
| notifications-worker | `deliveries` rows with a lease | a message claimed by a dead worker is taken over when its lease (30 s) runs out and sent again **with the same key**, which the vendor treats as the same message |

## Watching the queues and the work

- RabbitMQ console http://localhost:15672: queues named in `docs/events.md`; a queue called `<name>.dead` holds messages that
  failed after all their retries. Look at one with "Get messages"; fix the cause; move them back with the shovel or by
  publishing them again; they are safe to repeat.
- Progress endpoints (staff): cards `GET /api/admin/cards/progress` and `/verify`; evaluation `GET /api/admin/overview`,
  `/api/admin/releases/{id}`; notifications `GET /api/admin/notifications/summary`; public `GET /api/admin/publication`;
  objections `GET /api/admin/objections/summary`. The web interface's Monitoring page shows these.
- Audit: `GET /api/admin/audit` (evaluation), `GET /api/admin/notifications/audit`, per-card history
  `GET /api/admin/cards/{applicantId}`, per-payment evidence `GET /api/admin/payments/{applicantId}`.
- Logs are JSON (pino); every event carries a trace ID that is copied to everything it causes.

## Migrations

Each service has its own migrations folder and a one-shot `<service>-migrate` container that runs before the service starts
(empty database to current). They are forward-only SQL. Roll forward by adding a migration; do not edit an applied one. To
check a clean build: `docker compose down -v && docker compose up --build -d`.

## Backups and restore

1. Databases: `docker compose exec postgres pg_dump -U postgres -Fc registration_db > registration.dump` for each of
   `registration_db exam_db evaluation_db cards_db public_db notifications_db`. Restore with `pg_restore`.
2. Object store: copy the `objectstore-data` volume while the store is stopped, or sync the bucket with any S3 tool
   run inside the Compose network against `http://objectstore:9000` (the port is not published to the host). Scans (`scans/<sha256>`) and cards (`cards/...`) are
   content-addressed, so a restored copy can be verified by checksum.
3. RabbitMQ and Redis hold no truth. Queues can be rebuilt because every event is in an outbox; the platform clock
   offset and flags in Redis are only for demos and chaos tests; the Public cache refills itself.
4. Restore order: databases and object store first, then start the services. The read models in Public can be rebuilt by
   publishing events again (reset the Public database, then re-announce the revisions and cards).

## Incident runbooks

| Symptom | What to do |
|---|---|
| Payments stay pending | the callback did not arrive: `POST /api/admin/payments/reconcile {"olderThanMs":0}` asks the gateway; it also runs every 30 s |
| A refund shows `requested` for long | `POST /api/admin/objections/refunds/process`; the gateway pays a refund ID once, so repeating is safe |
| Cards stuck | `GET /api/admin/cards/progress`; check `cards.render.bulk` is not paused; restart the worker; then `POST /api/admin/cards/reconcile` (requeues waiting cards whose work was lost) |
| A card file is missing or damaged (verify shows `missingObjects` or `mismatchCount`), or a worker died between writing a file and saving it | `POST /api/admin/cards/reconcile` with `{"repair":false}` to see what it would do, then `{}` to do it. Damaged cards are rebuilt (same version and bytes; their QR codes stay valid) and recorded as `repaired` in the card's history. Files nobody recorded are listed as `orphanObjects`; nothing is deleted, an operator decides. Safe to repeat and safe during the bulk run |
| Someone is guessing passwords or dates of birth (many 401 then 429) | Limits are already on: staff login 60 a minute per address, candidate login 600 a minute per address and 20 attempts in 10 minutes per applicant ID, applications 600 a minute per address. Tune with `STAFF_LOGIN_RATE_LIMIT_PER_MINUTE`, `LOGIN_RATE_LIMIT_PER_MINUTE`, `CANDIDATE_LOGIN_ATTEMPTS_PER_APPLICANT`, `APPLICATION_RATE_LIMIT_PER_MINUTE`. Counts are per process. Behind the web container's nginx, `TRUST_PROXY=1` (set in Compose) makes them see the real client, not the proxy |
| An applicant's fee must be waived | `POST /api/admin/applicants/{id}/waiver {"reason":"..."}` (finance or controller). Refused if the fee is paid or a payment attempt exists |
| Allocation blocked | the run report lists why (capacity or an accessibility need that cannot be met); fix capacity and run again |
| A sheet cannot be read | it appears in the review queue (`GET /api/review/sheets`); results cannot be published until every sheet is resolved |
| A corrupt sheet image arrived | it is parked as `corrupt` with an alert in the audit log (`batch.needs-attention`); nothing behind it waits. Rescan: send the sheet again in a new batch and the good copy replaces the parked one. Or `POST /api/review/sheets/{id}/reject` with a reason |
| A sheet is held because its candidate was marked absent | `GET /api/review/sheets?status=flagged` (the note says so). Either the attendance is wrong: report the correction (`POST /api/centre/attendance` with a later `markedAt` saying present) and the sheet is released and scored once; or the sheet is wrong: `POST /api/review/sheets/{id}/reject {"reason":"..."}`. Keying it in is refused while the candidate is absent. Absence reported **after** normalisation blocks publication (the release shows `staleResults`); issue a new release over the same keys and normalise again |
| A centre must close | `POST /api/admin/centres/{centre}/cancel {"reason":"..."}` (controller). Only that centre's candidates move; cards are reissued and each mover gets one SMS. Not undoable: it is a new run in force, the old one stays on record. `GET /api/admin/cancellations` shows how far the announcement has got; a crash is finished by the 10-second sweeper |
| The merit list or a read model was lost | `POST /api/admin/revisions/{n}/reannounce` on the Evaluation service for each published revision (board or controller), then wait for the Public read model's counts to return (`GET /api/admin/publication`). Nothing is notified again and the history is unchanged |
| One shift's normalisation was wrong after publication | create a new release over the same key versions with a new `normalisationVersion` (`POST /api/admin/releases`), normalise, publish as the next revision with a reason. Departments get a notice marked as a correction with the number of results changed; a department that is down is retried, parked with an alert, and `POST /api/admin/departments/{id}/redeliver` after it recovers |
| Events in a shape a service does not know | the message is dead-lettered at once (`<queue>.dead`, reason in `x-error`), the queue carries on. Deploy the consumer that knows the version, then replay from the dead-letter queue. During a rolling upgrade, announce profiles again in the current shape with `POST /api/admin/eligibility/reannounce` |
| A key was wrong after publication | add a new key version, create a new release, normalise, publish a new revision with a reason; candidates see the old and new marks and the explanation. Nothing is edited in place |
| SMS vendor down or silent | the notifications worker backs off, then falls back to WhatsApp after four failed attempts or after 30 s without a receipt; watch `GET /api/admin/notifications/summary` (`unreached` must reach 0) |
| A department stays unreachable | its notice is retried with growing delay, then parked as `dead` with an alert; after the department is fixed, `POST /api/admin/departments/{id}/redeliver` |
| Result lookups slow | scale `public-api`; the Redis cache absorbs repeats; rate limits return 429 with `retry-after` |

## Numbers, and where they come from

These are **arithmetic from the brief** and **measurements on a development laptop**; none is a result of the full stack.

| Quantity | Value | Basis |
|---|---|---|
| Result lookups | 20 lakh in the first hour = about 556 per second on average | brief; peak assumed several times that |
| Notifications | 9 lakh in 30 minutes = 500 messages per second | brief |
| One SMS vendor line | 100 per second, so 9 lakh takes **2.5 hours** | brief. To meet 30 minutes through SMS alone the board needs at least five vendor lines (500/s), or WhatsApp carries the rest. WhatsApp costs about 16 times as much per message in the simulator's price list (0.04 against 0.0025), so it is used only as fallback |
| SMS silently dropped | 2%, i.e. 18,000 candidates | brief; found by missing receipts after 30 s, then sent by WhatsApp |
| Admit-card downloads | 9 lakh in 48 hours = about 5 per second on average | brief; a few thousand per second only if all arrive at once |
| Admit-card rendering | about 30 cards per second per process (300 cards in 10 s, 276 MB) | `tools/bench-cards.ts`, one process, on a laptop; 9 lakh cards = about 8 hours on one process, so about 1 hour with 8 workers (the database and object store were not in the measurement, so real throughput will be lower) |
| Admit-card storage | about 94 KB per card with a synthetic 160x200 photo, 9 lakh = about 85 GB; real photos will differ | `tools/bench-cards.ts` |
| Allocation | the algorithm alone was run in memory at 9 lakh during development (it produced the fallback figures in docs/solution.md); no timing or memory figure is claimed here. Re-run `tools/bench-allocation.ts 900000` to measure on your machine. The database-backed run at that size has **not** been run | `tools/bench-allocation.ts` |
| Message volume per revision | one `results.revision-published` event per 500 candidates = 1,800 events for 9 lakh | `emitRevision` |

## Result-lookup load test (measured)

Run on 6 December 2026 with `npx tsx tools/bench-lookups.ts --scale 480 --seconds 10 --users 1,8,32,128,256`; the raw output is
`docs/load-test-results.json`. The tool starts the platform in one process, publishes real results by running scenario 10 for
480 candidates (two live revisions), then drives `GET /api/public/results?applicantId=…&dob=…` for 200 of those candidates from a
**separate** process (`tools/loadtest.ts`) at rising numbers of concurrent virtual users. Every request returned 200 with a real
result; 16,172 requests, no errors.

| Concurrent users | Requests per second | p50 | p95 | p99 | max |
|---|---|---|---|---|---|
| 1 | 172 | 3 ms | 17 ms | 29 ms | 96 ms |
| 8 | 309 | 23 ms | 50 ms | 73 ms | 99 ms |
| 32 | 372 | 78 ms | 132 ms | 168 ms | 214 ms |
| 128 | 347 | 330 ms | 630 ms | 702 ms | 721 ms |
| 256 | 380 | 651 ms | 833 ms | 863 ms | 895 ms |

Machine: AMD Ryzen 5 PRO 3500U (4 cores, 8 threads), 6 GB RAM with about 0.6 GB free, Windows 11, Node 24.11. The server process grew
from 220 MB to 388 MB resident across the run.

**Where it starts to struggle.** Throughput stops rising at about 8 to 32 concurrent users, at roughly 310 to 380 requests per
second. After that more users only add waiting time: p50 is about users ÷ throughput (256 ÷ 380 = 0.67 s, observed 0.65 s), the
classic sign of one saturated resource. The server process used about one core at every step from 8 users up (0.95 to 1.0). That
fits the single Node event loop, which here also runs the in-process PostgreSQL (PGlite) and the idle services, being the limit.
Under about 50 ms p95 the system is comfortable (up to 8 users); at 32 users p95 is 132 ms; at 128 users p95 is 630 ms.

**What this does not tell you.**
- It is not the Compose stack. The database is PGlite (PostgreSQL compiled to WebAssembly, on the same thread as the API), the cache
  is in memory, there is no network between processes, and one process hosts all six services. A real PostgreSQL server and Redis
  will change the per-request cost in a direction **not measured here**. Use the shape (a plateau, then latency in proportion to
  users), not the absolute figure.
- The CPU figure is the server process's CPU divided by the wall time of the whole generator run, which includes the generator
  fetching its sample of candidates before the timed part. The idle baseline was not measured separately. The generator's own CPU
  was not measured, so the generator cannot be ruled out as part of the limit, though a Node client doing about 380 requests per
  second is far below what one process normally manages.
- Only 200 distinct candidates were looked up repeatedly, so the per-candidate cache was warm after the first pass. Cold lookups
  (a database read per candidate) were not measured separately.
- One address, no per-address limit (the harness sets it very high). In production the limit is 120 requests per minute per
  address, so a single address cannot do this.
- A finding from reading the code, **not changed**: every lookup calls `liveRevisions` (a database read of the revisions table)
  before it looks at the cache, so on result day the database sees at least one query per lookup however well the cache works.
  Keeping that small list in the process for about a second would remove it. Worth measuring against a real PostgreSQL first.

**What it means for result day (arithmetic, not a measurement of the full stack).** The brief's 20 lakh lookups in the first hour is
556 a second on average. At about 370 a second per process in this setup that is two copies on average and, if the peak is five
times the average (an assumption; the brief only says "several times"), about eight copies. Re-measure on the Compose stack with
`docker compose run --rm load-test --target results --users 200 --seconds 20` before relying on it.

## Deployed setup

**There is no public deployment yet.** Everything below describes what the repository is built to run as, and what a deployment
would add; nothing here has been run on a server.

- As built: the Compose file (31 services including six one-shot migrations, five simulators and the web container) on a single
  host, one copy of each worker. Every published port is bound to `127.0.0.1` (APIs, simulators, RabbitMQ console); the web
  container's nginx on 8080 is the entry point and forwards `/svc/<service>/` to the APIs. A public deployment should expose
  only that one, through HTTPS.
- A public demo, if approved, is one VM running this Compose file behind HTTPS (a reverse proxy with a free certificate), with
  `TEST_CONTROLS=0`, every secret replaced (see Security notes), and `DEMO_PASSWORD` set to a random value that is shared only with
  reviewers, since each role logs in with that one password.
- A production shape (design only): stateless APIs and workers as several containers behind a load balancer; managed PostgreSQL with
  one database per service and a read replica for Public; a three-node RabbitMQ cluster or a managed broker; managed Redis; an
  S3 bucket with a CDN in front of card downloads; the simulators replaced by the real vendors, gateway and hubs.

## Admit-card release

| Quantity | Value | Basis |
|---|---|---|
| Work | 9 lakh cards, rendered in the background in a bulk lane; replacements go through an urgent lane | brief; `topology.ts` |
| Render rate | about 30 cards per second per worker process | **measured**, `tools/bench-cards.ts`, one process, laptop, database and object store not included |
| Time to render all | about 8.3 hours with one worker, about 1 hour with 8 | arithmetic from the measured rate; real throughput will be lower |
| Storage | about 94 KB per card, about 85 GB for 9 lakh | **measured** with a synthetic photo; real photos differ |
| Downloads | 9 lakh in 48 hours = about 5 a second on average | brief |
| Download traffic | about 85 GB out over the 48 hours | arithmetic from the card size |

What scales: render workers (`--scale cards-render-worker=N`), the object store, and downloads (put a CDN in front). What breaks
first: render throughput if too few workers are started, then the write rate of the cards database and the object store, which was
never measured with real servers. Candidates who need a card now are served from the urgent lane, so a long bulk backlog does not
delay them. Check progress with `GET /api/admin/cards/progress`, completeness with `/verify`, and repair with `/reconcile`.

## Result day

| Quantity | Value | Basis |
|---|---|---|
| Lookups | 20 lakh in the first hour = about 556 a second on average | brief |
| One lookup process | about 310 to 380 a second before latency climbs | **measured**, in-process stack only (section above) |
| Notifications | 9 lakh within 30 minutes = 500 a second | brief |
| SMS vendor | 100 a second, so 9 lakh takes 2.5 hours | brief; arithmetic |
| Events | one per 500 candidates per revision = 1,800 for 9 lakh | `emitRevision` |
| Notification pipeline throughput | **not measured** | |

The 30-minute target for 9 lakh notifications **cannot be met through one 100-a-second SMS line**: that takes 2.5 hours, and
WhatsApp is used only as the fallback for dropped or failed messages. To meet it the board needs at least five SMS lines (500 a
second) or to send part of the volume by WhatsApp deliberately; the code does not yet split volume across channels on purpose.
Of the 2% of SMS the vendor drops silently (18,000 candidates) none is lost: missing receipts are found after 30 seconds and the
message goes by WhatsApp (invariant 9, scenario 13 with the simulators).

## What breaks first, and what scales

In the order I expect it to bite (an assessment from the design and the measurements above, not observed on a real stack):

1. **Result notifications**, by the vendor's 100 a second rather than by our code. Mitigation: more lines, or deliberate use of
   WhatsApp; not implemented.
2. **Public API on result day.** One process saturates at a few hundred lookups a second here. It scales by adding copies (it is
   stateless and reads only its own read model and Redis), so it is the easiest thing to fix; the extra database read per lookup
   (see above) is what to remove first.
3. **PostgreSQL for the Public read model** once the copies multiply: scale up, add a read replica, or cache the live revisions.
4. **Admit-card rendering** if workers are not scaled; the bulk lane simply takes longer and the urgent lane is unaffected.
5. **A single allocation run.** One run is not split across workers; the algorithm alone ran at 9 lakh in memory during
   development, the database-backed run at that size has **not** been run, so its time and memory are unknown.
6. **Rate limits are per process**, in memory. With several copies each counts separately, so a client can exceed the intended
   limit by the number of copies; a shared counter in Redis would fix that.

Scales by adding copies: APIs, render workers, ingest and scoring workers, notification workers. Does not: one allocation run, one
PostgreSQL primary per service, RabbitMQ per queue (use the cluster's quorum queues or shard by name if one queue saturates).

## Draining queues and recovering

**Reading a backlog.** In the RabbitMQ console (http://localhost:15672) a queue with many **Ready** messages and few consumers is
waiting for workers; many **Unacked** means workers are busy or stuck. Time to drain is roughly
`backlog ÷ (workers × one worker's rate)`: for cards, 30 a second per worker; for SMS, at most the vendor's 100 a second whatever
the number of workers.

1. Confirm the consumers are running: `docker compose ps`, `docker compose logs <worker>` ("ready").
2. Add workers: `docker compose up -d --scale cards-render-worker=8` (also the scoring, ingest and notification workers). Copies
   never do the same work twice (queue delivery or `FOR UPDATE SKIP LOCKED`).
3. If a downstream system is slow or down, **pause the bulk lane** so the rest keeps moving, and resume afterwards:
   `POST /api/admin/cards/lanes/bulk {"paused":true}` and `POST /api/admin/notifications/lanes/sms {"paused":true}`. Nothing is
   lost while paused; messages wait in the queue.
4. Failures are retried with growing delays (the schedule per queue is in `packages/shared/src/topology.ts`, from 0.5 s up to
   2 minutes); after the last retry a message goes to `<queue>.dead` and stays there. Look at it, fix the cause, publish it
   again; consumers drop repeats, so replaying is safe.
5. Check the end state, not just the queue depth: cards `GET /api/admin/cards/verify` (`missingObjects` and `mismatchCount` must be
   0); notifications `GET /api/admin/notifications/summary` (`unreached` must reach 0); payments `POST /api/admin/payments/reconcile`;
   scoring `GET /api/admin/releases/{id}`.

**After a crash or restart** each worker resumes from its own database (table above). A worker killed halfway leaves nothing to
clean up by hand. **After losing the broker's volume** the queued messages are gone and are *not* republished automatically; the
repair paths that exist are the sweepers and reconcile calls (seat publication every 10 seconds, `cards/reconcile`,
`payments/reconcile`, notification lease takeover). This case was **not exercised**.

## How marks and money stay correct

- **Money.** One payment order per applicant; the gateway is given an idempotency key, so a repeated request is the same payment;
  confirmation by callback is backed by a reconcile that asks the gateway every 30 seconds; refunds for upheld objections have a
  derived ID, so the gateway pays each once; payment state only moves forward, under a row lock. Tested with random sequences
  (`tools/test/payments.test.ts`). Not tested against a real gateway.
- **Marks.** A score row is written once per (sheet, key version) and the database refuses updates and deletes
  (`evaluation.test.ts`). Every published mark traces to the sheet image, the key version and the normalisation version
  (`GET /api/admin/marks/{id}`). Results are published only when every sheet is scored against the final key. A correction is a new
  numbered revision with a reason; earlier revisions stay.
- **Backups.** Take a database dump and an object-store copy before a release or a publication, and again after (see Backups).

## Monitoring and alerts

**What exists.** `GET /health/live` and `/health/ready` on every API and simulator; JSON logs with a trace ID carried through every
event; the progress and audit endpoints listed above; audit entries at level `alert` (Evaluation `GET /api/admin/audit?level=alert`,
the `alerts` count in the notifications summary), raised when a batch needs attention, a department notice goes dead, or a WhatsApp
receipt is missing; and the RabbitMQ console.

**What does not exist.** No metrics endpoint, dashboards or automatic alerting, and nothing pages anyone. The rules below are a
proposal to wire into whatever monitoring a real deployment has; the thresholds are starting points, not tuned values.

| Alert | Condition | Why |
|---|---|---|
| Dead letters | any message in a `*.dead` queue for more than 5 minutes | a message exhausted its retries |
| Stalled queue | Ready messages rising for 10 minutes with 0 consumers | a worker is down |
| Backlog age | oldest Ready message in a bulk queue older than 15 minutes during a release | too few workers |
| Unsent events | rows older than 1 minute in a service's outbox that are still unpublished | the broker or the publisher is down |
| Notifications | `unreached` above 0 at 25 minutes after publication; any `whatsapp.unconfirmed` alert | the 30-minute promise is at risk |
| Payments | payments pending for more than 2 minutes after the gateway's callback should have arrived | callbacks lost; reconcile |
| Cards | `cards/verify` showing `missingObjects` or `mismatchCount` above 0 | a card file is lost or damaged; run reconcile |
| Public API | p95 above 500 ms, or 429s above 1% of requests | result day overload; add copies |
| Readiness | any `/health/ready` failing for 1 minute | a dependency is unreachable |
| Capacity | PostgreSQL connections or CPU above 80%; object store or disk above 80% full | headroom |

## Rough monthly cost

Everything here is an **estimate** from assumed unit prices, in US dollars with ₹85 to the dollar. None was bought or quoted. List
prices change and differ by provider and region; replace each line with a real quote. Only the card size comes from a measurement.

| Line | Assumption | US$ a month |
|---|---|---|
| **A. Public demo (one VM running this Compose file)** | 4 vCPU, 8 GB, 80 GB disk on a mainstream cloud; a budget VPS is cheaper. Free certificate. The stack has never been run, so 8 GB is a guess; measure first | 20 to 70 |
| **B. Always-on production baseline** | | |
| Application nodes | 3 nodes of 4 vCPU and 16 GB for about a dozen API and worker containers | 350 to 450 |
| PostgreSQL, managed, high availability | 2 vCPU, 8 GB, 300 GB, one instance per environment holding the six databases | 250 to 350 |
| RabbitMQ | one 2 vCPU, 8 GB machine or a small managed broker | 50 to 150 |
| Redis, managed | about 3 GB | 50 to 80 |
| Object storage | cards about 85 GB (measured size per card × 9 lakh) plus scans about 270 GB (assumed 0.3 MB a sheet, not measured) | about 10 |
| Load balancer, TLS | | about 25 |
| Logs, metrics, backups | | 50 to 100 |
| **Baseline total** | | **about 800 to 1,200** (about ₹70,000 to ₹1,00,000) |
| **C. Extra on result day (one-off)** | | |
| More Public API copies | about 8 small copies for 6 hours, from the lookup arithmetic above | 5 to 15 |
| Data transfer | results about 4 GB (20 lakh × about 2 KB, an assumption); cards about 85 GB over 48 hours | about 10 |
| SMS, 9 lakh | assumed ₹0.20 each; real prices and registration fees vary | about 2,100 (₹1.8 lakh) |
| WhatsApp, 18,000 dropped SMS | assumed 16 times the SMS price, the ratio in the simulator's price list (0.04 against 0.0025) | about 680 (₹58,000) |

**Reading it.** The always-on platform is roughly a thousand dollars a month. On result day the messages cost more than the whole
month's servers, so the vendor contract matters more than the instance sizes, and cutting infrastructure saves little. The demo (A)
is small by comparison. Nothing in this section has been charged or committed.

## Security notes

- Passwords and secrets in `docker-compose.yml` and the tests are local demo values. A public deployment must set
  `AUTH_SECRET`, `DEMO_PASSWORD` (or replace the demo login), database, RabbitMQ and S3 credentials, `GATEWAY_SECRET`,
  `VENDOR_SECRET`, `DEPARTMENT_SECRET_MASTER`, `QR_SECRET`, `OPERATOR_TOKEN`, and `TEST_CONTROLS=0` (removes the clock
  control and fault injection endpoints).
- Serve the web interface over HTTPS before any real login; the demo does not terminate TLS.
- Candidates see only their own data; the public QR check shows a masked name, centre and shift; a wrong date of birth is
  answered like an unknown candidate; lookups are rate limited per address and the department endpoint per token.
- No real personal data is used anywhere: names, dates of birth and phone numbers are synthetic.
