# Solution

## Requirements derived for allocation

1. Every eligible applicant (fee paid or waived) holds exactly one seat.
2. No centre, shift or seat type is allocated beyond its capacity.
3. The same applicants, capacity, shift policy and algorithm version give the same output.
4. Order of service: preference round, then application time, then applicant ID.
5. Accessibility needs are always met; if they cannot be, the run is blocked.

## Open questions and decisions

| Question | Decision | Status |
|---|---|---|
| Are 200-1,200 seats per shift, per day or in total? | The brief does not say. Capacity is data: one row per centre, shift and seat type. The generator takes an explicit `basis` (`POST /api/admin/capacity`, recorded in the capacity version's label): **`per-shift`** (default) gives every shift of a centre that many seats; **`centre-total`** splits the figure over the three shifts. The default follows the brief's invariant 2, "no centre **and shift** is ever allocated more candidates than it has seats", which counts seats per centre and shift, and it is the only reading that can seat 9 lakh: at most 450 x 1,200 = 5.4 lakh seats exist under `centre-total`, and allocation then stops and names the shortage (tested in `services/exam/test/capacity.test.ts`). | Assumption, now configurable; the board should confirm |
| Does a scribe imply ground floor? | No. The needs are separate; seats are typed: ground+scribe, ground, scribe, ordinary. | Assumption: a scribe needs a scribe-capable seat |
| Preference order or application time first? | All first preferences by time, then second, then third, then a fixed district order. | Decision |
| How are shifts assigned? | Chosen with the seat. Policy is configurable: `balanced` (default) or `in-order`. Nothing in the brief asks for balance, and no claim is made that it affects normalisation. | Assumption |
| Accessibility versus queue order | Needs restrict seat types but never reorder the queue. A seat is withheld only if taking it would leave someone's need unmeetable. This guarantees a suitable seat, not a preferred district. | Decision |

## Requirements derived for the exam fee

1. An applicant is charged successfully at most once.
2. A timeout means "unknown", never "failed".
3. A confirmed success is never downgraded by a later or contradicting notice.
4. Payment state, applicant state and the eligibility event change together.

| Question | Decision | Status |
|---|---|---|
| How do we avoid a second charge after a timeout? | One order per applicant for life; every retry reuses its order ID. | Assumption: the gateway treats the order ID as an idempotency key and charges it successfully at most once |
| Callback and status query disagree | Success from either is accepted and final; failure never overrides success. | Decision |
| Callback never arrives | Pending payments older than 5 minutes are queried every 30 seconds. | Decision |
| A different transaction ID for a paid order | Recorded as `conflicting-transaction` for manual review; no automatic refund yet. | Limitation |
| How does a candidate log in? | The application response returns a token; later sign-in is applicant ID plus date of birth (`POST /api/auth/candidate`); a wrong ID and a wrong date answer identically. No OTP. | Assumption: ID plus date of birth is enough for a take-home |
| Fee waiver ("a full waiver for eligible applicants") | `POST /api/admin/applicants/{id}/waiver` (finance, controller) records who and why, makes the applicant eligible and tells the exam service in one transaction, as a confirmed payment does. It is refused once the fee is paid or **any** payment attempt exists, because a late gateway callback could still charge the applicant. How eligibility for a waiver is decided is outside the brief: a person decides and calls this. There is no approval workflow or applicant-facing request. | Decision; tested in `tools/test/registration.test.ts` |

## Why some applicants get none of their districts

**What "rank 4" means.** Each applicant gives three districts. "Rank 4" in the benchmark means an applicant whose three districts were all full by the time their turn came, and who was therefore given a seat in a **district they did not list**. **The brief does not authorise this.** It says seats go "by district preference, then by application time" and that each candidate holds exactly one seat (invariant 3), and it says nothing about a fourth choice. The fallback round exists only so that invariant 3 can hold when someone's three districts are full; the order it uses (district code) is an arbitrary tiebreak because the brief gives no geography. If the board prefers to leave such applicants unseated, or to ask them for more choices, that is a policy change, not a bug fix, and it would need an extra step in the run. Nobody is left without a seat in the demo data, because total capacity exceeds demand; the fallback figure is reported with every run.

In the demo data about 5.3% (47,661 of 900,000, measured in memory) are placed by the
fallback round. `tools/fallback-analysis.ts` shows:

- **It is not forced by capacity.** Ignoring accessibility seat types, a maximum-flow
  solution seats all 900,000 inside their own three districts (the tool re-checks that
  solution).
- **It follows from the ordering rule.** Seats go to whoever is first in the round and
  application-time order. Popular districts (D01: 3.2 first choices per seat) fill early,
  often with applicants who also listed a district that never fills. Later applicants whose
  three districts are all popular then find them full.
- **It depends on synthetic data.** Demand skew and the spread of capacity are generated,
  not real.
- Fallback uses district code order because the brief gives no geography.

The stated rule is kept. Placing more people within their preferences would mean giving
up strict application-time order, which is for the board to decide. In a 1/20 model
(45,000 applicants, 5.22% fallback, an estimate): by need, none 5.19%, ground floor 5.73%,
scribe 7.65% (28 of 366), both 5.08%; D01 first-choice applicants 18.8%; no seat was
withheld by the protection check. Exact full-size figures by district and need are stored
in each run report and still have to be produced on the platform.

## Architecture

Six services, each with its own PostgreSQL database and login; they share only events (RabbitMQ) and HTTP.

| Service | Owns | Workers |
|---|---|---|
| Registration | applications, fee payments, objections and refunds, photos, candidate login | outbox relay, reconciliation timer |
| Exam | capacity, allocation runs and seats | allocation worker |
| Cards | admit cards (PDF in object storage), QR tokens | render worker, two lanes (bulk, urgent) |
| Evaluation | answer keys, key releases, scanned sheets, scores, normalisation, result revisions | ingest worker, scoring worker |
| Public | read models for QR check, result lookup and the department merit list | none (fed by events) |
| Notifications | notifications per candidate and channel, department notices | notification worker (release, SMS, WhatsApp, departments) |

Infrastructure: PostgreSQL, RabbitMQ, Redis (platform clock offset, fault flags, public cache), an S3-compatible
store (SeaweedFS in the Compose stack; the code only needs an S3-compatible endpoint). Five simulators with fault injection and operator-token-protected controls: payment gateway, scanning hub,
SMS vendor, WhatsApp vendor, departments. Event catalogue: [events.md](events.md); HTTP: [openapi.yaml](openapi.yaml);
running it: [operations.md](operations.md).

Patterns used everywhere: a transactional **outbox** (state and its announcement commit together) and an **inbox**
(a consumer records the message ID in the same transaction as its effect), so delivery can repeat without effect;
**versioned events** (`applicants.eligible` v1 and v2 are both accepted); **retry queues with growing delays and a
dead-letter queue** per consumer queue; **priority lanes as separate queues** with separate consumers; **back-pressure** by
prefetch limits and pausable lanes; **cursor-based resumable announcements** (seats, result revisions) whose cursor moves in the
same transaction as the event; a **controllable clock** shared through Redis so "an hour later" needs no waiting;
**trace IDs** copied from cause to effect.

## Decisions and assumptions for the later scenarios

| Topic | Decision | Status |
|---|---|---|
| Marks | Kept in integer quarters (+4, -1, 0), so -0.25 never drifts. A dropped question gives +4 to everyone, including blanks. A multi-answer question accepts any listed letter. | Decision |
| Normalisation | `(raw - shift mean) / shift SD * overall SD + overall mean`, rounded half away from zero to 2 decimals, population SD computed exactly from integer sums. A shift with SD 0 is placed at the overall mean (the formula would divide by zero). | Decision; the brief does not say population or sample SD, nor how to treat SD 0 |
| Merit order | normalised marks, then fewer wrong answers, then earlier date of birth, then applicant ID so the order is total and repeatable. | Decision (last step added) |
| Key corrections | Never edit a key: add a version; a **release** names one key version per shift; creating it rescores only sheets whose shift's key changed, adding a score row (scores are immutable by database trigger). | Decision |
| Publication | Only from the **latest** release, only when every sheet is scored under it and no sheet waits for a person, normalised, and not before the announced minute (`publishAt`, by the controllable clock). Each publication is a numbered **revision** with a reason; per-candidate explanations list the questions that changed. | Decision (invariants 5 to 7) |
| Unreadable or corrupt sheets | Block publication, not scoring of others; resolved by people in a review queue. | Decision |
| Admit card replaced | Card version only increases; the old version is invalid everywhere at once (QR is checked against the Public read model, which keeps the highest version seen and ignores older events). | Decision (invariant 8) |
| QR content | `applicantId.version.hmac`; checked for authenticity without a lookup first. The public check shows a masked name, centre and shift. | Decision (invariant 10) |
| Sheets uploaded twice | Content-addressed storage (`scans/<sha256>`); a manifest of checksums; resume sends only missing files; a repeated batch or the same sheets under a new batch ID are recognised. | Decision (invariant 4) |
| Objection fee | Rs 100 per (candidate, shift, question), order ID derived from those so one charge at most. Upheld and paid: refund ID derived from the objection, the gateway pays a refund ID once and never more than was charged; our status moves forward once. A candidate's shift is **supplied by the candidate** (Registration does not hold it); a production system would check it against the seat. | Decision; assumption on shift |
| Notifications | One row per notification per channel (unique), so a channel can never carry the same message twice. The vendor is sent the same idempotency key on every retry. "Accepted" is not "delivered": a message with no receipt after 30 s is treated as lost and sent by WhatsApp; a late receipt still counts. Nothing is released before the announced minute. | Decision (invariant 9) |
| Phone numbers | Synthetic and derived from the applicant ID; the platform holds no real contact details. | Assumption |
| Departments | Forty departments, each with its own endpoint and secret (derived from one master value, so none is stored); one signed notice per department per revision, retried with growing delay and then parked for a person; a department reads the merit list through a signed-in, per-token rate-limited endpoint with no personal details. | Decision |
| Object store image | SeaweedFS (`chrislusf/seaweedfs:4.00`) in Compose. The code needs only an S3-compatible endpoint (path-style, static keys, create and head bucket, put, get, head, list v2). MinIO was dropped: its community image is no longer pullable anonymously (Docker Hub has no such repository; quay.io answers 401). SeaweedFS was chosen by reading its 4.00 source, which serves each call we make, reads its admin key from `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, and answers `/healthz`; its default of pre-allocating 1 GB per volume is switched off. | Decision; **never started**, so the command line and health check are untested |
| Scoring versus normalisation when a sheet cannot be read | Scoring never waits for an unreadable, corrupt or flagged sheet: every readable sheet is scored at once and the review queue works in parallel. **Normalisation and publication do wait**, because the statistics are over everyone and a result is published only when every sheet is scored (invariant 6). | Decision (scenarios 8, 11, 16) |
| Centre cancellation is not a full rerun | Re-running the allocation on the reduced capacity would be deterministic but would reshuffle thousands of people who need not move. A cancellation builds a **new immutable capacity version** (the centre has no seats) and a new run that copies every untouched seat and places only the cancelled centre's candidates, in the order the brief gives, checked by an independent SQL verification. It is a deterministic function of (the run in force, the centre). Each mover gets a reissued card (old QR invalid at once) and exactly one seat-change notification, sent ahead of result messages. | Decision; the pure function is tested against an exhaustive oracle (4,000 random cases) |
| A protective refusal and a later seat | While allocating, a seat is withheld from someone if taking it would leave another person's accessibility need unmeetable (`refused`). A bug was found while building scenario 3: a candidate who was placed after such a refusal was excluded from seat announcements and from the seats list. The filter was removed; `refused` is now only a record of why a first choice was skipped. | Bug fixed |
| Rebuilding the merit list | The Public read model is fed by events only, so it is rebuilt by having the Evaluation service **announce each stored revision again** (`POST /api/admin/revisions/{n}/reannounce`) from its immutable records. Consumers keep what they already hold, notifications are not sent again, and the rebuilt merit list and every candidate's history are compared byte for byte with the published ones (scenario 18). | Decision |
| Attendance (scenario 15) | The Exam service keeps every mark a centre reports and believes the one **made** last, never the one delivered last; at the same instant "present" beats "absent" (wrongly marking someone absent costs them more). A mark for someone not seated at the reporting centre is refused and named. Evaluation holds back the sheet of a candidate found absent, whether already scored or arriving later: it is flagged, not scored again, left out of the statistics, and needs a person to reject it. A later correction to "present" releases it automatically and it is scored once. If news of absence arrives after normalisation, publication is refused (a result built on a held sheet is stale) and nothing stored is edited; if the result is already published, an alert is raised and nothing changes silently (invariant 7). | Decision |
| Correcting a normalisation (scenario 14) | A correction is a new **release** with the same key versions and a new normalisation version (`norm-1.1`), published as the next numbered revision with a reason. Scores under the same keys are still true, so nothing is rescored. Department notices say whether they are a correction and how many results changed. The wrong statistics in the scenario are injected through a test control (`/api/admin/test/normalisation-fault`), which exists only when `TEST_CONTROLS=1`. | Decision |
| Event versions (scenario 17) | `applicants.eligible` has versions 1 and 2. Consumers accept every listed version and ignore fields they do not know; a version nobody knows, or a damaged payload, is a **poison message**: it is dead-lettered at once (no retries), and the queue behind it carries on. Cards and Evaluation take what they can from a version-1 message (it has no profile) and do not invent one; after an upgrade, `POST /api/admin/eligibility/reannounce` announces profiles again in the current shape. | Decision |

## Verification status

Labels: **unit** (pure code), **integration** (real HTTP servers and real SQL, in-process stores), **simulated** (a fault is a
thrown exception, not a real process kill), **container** (the Compose stack, never run).

| Area | Evidence | Label | Not verified |
|---|---|---|---|
| Allocation algorithm | exhaustive-search comparison (65,536 cases), 16,000 random inputs against a reference allocator, invariants 2 and 3 on 2,000 random inputs, queue order on 5,000 random inputs | unit | scale beyond 7 applicants in the comparisons; database-backed run at 9 lakh |
| Registration to allocation | 2,000 applicants through events | integration | real RabbitMQ |
| Payments (scenario 1) | timeout, duplicate and hour-late callbacks, forged, wrong amount, conflicting transaction, reconciliation; 25 random sequences | integration | real gateway behaviour |
| Admit cards (scenarios 4, 5) | ~240 candidates; worker killed at a third; no gaps, no duplicates; every card read back from the store against its checksum; QR valid, replaced, forged; candidate download; photo change via urgent lane while the bulk lane is paused | integration, simulated kill | 9 lakh; real kill; real S3 |
| Sheet ingestion (scenario 7) | ~260 sheets; interrupted and resumed upload, repeated batch, new batch ID with the same sheets, damaged files, killed ingest worker; a 520-sheet batch, which is more files than one status answer lists (found when scenario 10 failed at 600 sheets; fixed in the hub simulator, which now keeps asking what is missing) | integration, simulated kill | real object store |
| Scoring and revisions (scenario 10) | 240 candidates; three shifts; 3 answers changed, 1 dropped, 1 made multi-answer; raw marks and normalised marks equal an independent calculation for every candidate; every sheet rescored under the right key version; first scores unchanged; numbered revisions; embargo before the minute; explanations; department merit list; scores cannot be updated or deleted | integration | 3 lakh sheets (scenario 11 covers a crash in-process; see its row) |
| Objections and refunds (scenario 9) | 90 objections; gateway timeouts, duplicate callbacks, a late contradicting failure, failed payments; refund answers lost; four workers settling at once; each upheld refunded exactly once; the gateway refuses to refund twice | integration | 12,000 objections |
| Notifications (scenario 13) | 400 candidates; SMS limited to 100/s with 2% silently dropped; duplicate receipts; worker killed after the vendor accepted a message; every candidate reached; only the dropped sent again by WhatsApp; vendor-side counts show no message twice; 40 departments, two of them down, recovered | integration, simulated kill | 9 lakh in 30 minutes (see operations.md); real WhatsApp receipts |
| Security | staff endpoints on every service and simulator control endpoints refuse unauthenticated calls; forged vendor receipts and department notices rejected | integration | penetration testing |
| Web interface | type-checked and built; **driven in a real browser (Chromium via Playwright) against the real services running in one process** (`tools/dev-platform.ts`): apply (found and fixed a bug: every form submitted empty fields), pay (paid, 50,000 paise), candidate sign-in, admit-card PDF download, QR check (valid, replaced, forged), result lookup before publication, staff sign-in and all nine staff screens, no horizontal overflow at 375 px | manual, integration | **not repeatable as an automated test** (no browser test runner is in the repository); photo upload, key entry, publication and revised-result screens were not driven; not run on Compose |
| Fee waiver | granted once, recorded, announced once, exam service informed; repeat changes nothing; refused after payment, without sign-in, from a candidate, without a reason; a waived applicant is never charged | integration | a payment attempt that is still pending when a waiver is wanted needs a person |
| Card file recovery | a missing file and a corrupted file are rebuilt (same version, same bytes, QR still valid, audit `repaired`); an unrecorded file is reported, never deleted; repeating changes nothing | integration, in-memory object store | S3 listing code (`list`) untested against a real server |
| Rate limits | one candidate's date of birth: 20 tries then 429, others unaffected; staff password: 429 after 60 a minute; applications per address | integration | `TRUST_PROXY=1` makes the limits count the client named by nginx's `X-Forwarded-For`, and without it a claimed address is ignored (`tools/test/trust-proxy.test.ts`); the real nginx in front was never run |
| Scan ingestion dead letters | a batch message for a batch that never existed is parked in the dead-letter queue, kept whole, and the next real batch still ingests | integration | real RabbitMQ retry delays |
| Review queue, scoring crash, result day, corrupt sheet (scenarios 8, 11, 12, 16) | unreadable sheets queued and keyed by people while readable ones are scored; a scoring worker killed halfway through a re-score (batches of 40) and restarted, with no sheet scored twice; results invisible before the announced minute and visible to everyone at it, lookups answering from the read model with the Evaluation API stopped; a corrupt image parked, an alert raised, nothing behind it blocked, a rescan accepted | integration, simulated kill | 3 lakh sheets, 20 lakh lookups; stopping real containers |
| Centre cancellation (scenario 3) | the busiest centre cancels; only its candidates move; every seat re-read before and after; the independent check passes; cards reissued, old QR invalid, others' valid; one seat-change SMS each by the vendor's own count; cancelling twice refused | integration, unit (4,000 random cases against an exhaustive oracle) | 900 movers at 9 lakh |
| Admit-card queue under load (scenario 6) | the bulk lane held; every candidate asks repeatedly and concurrently; every answer is 202 with a position, positions distinct and never worse as the lane drains; everyone ends with a real PDF; nobody can fetch another's card | integration | thousands of concurrent candidates against 9 lakh cards |
| Attendance (scenario 15) | one centre's marks delivered 6 hours late in shuffled, overlapping batches with repeats; the corrected candidate is believed present whichever order the marks arrive; absent candidates' sheets held (scored already, or arriving later), kept out of the statistics and the merit list; a later correction releases a sheet and it is scored once; absence found after normalisation blocks publication | integration | the brief's volumes; a real offline centre |
| Corrected revision (scenario 14) | one shift's statistics deliberately wrong; found by head count; corrected release with a new normalisation version; ranks change; revision 1's list is byte-identical afterwards; every department has a notice for each revision; one department down is retried, parked with an alert and delivered after redelivery; candidates see both revisions and an explanation | integration | a real day of outage (retries and a manual redelivery stand in for it) |
| Event versioning (scenario 17) | old and new announcements interleaved on the same queues; Exam allocates everyone; Cards and Evaluation wait for profiles they do not have; after profiles are announced again everyone has a card; an unknown version and a damaged payload are dead-lettered (counted through the broker) and do not block what follows; shared tests of the version rules | integration | RabbitMQ's dead-letter count is read through its management API, which the in-process broker does not have: the test reads the broker's own list |
| Merit list rebuild (scenario 18) | two revisions published; the Public read model is wiped; Evaluation re-announces; the rebuilt merit lists and every lookup match the published ones exactly; nobody notified again | integration | 9 lakh rows (not timed) |
| Random action sequences (invariant 4) | 150 generated sequences of uploads, repeats, ID reuse, uploads cut short and resumed, abandoned ingestion, unreadable and damaged sheets, keying, new key releases and killed scoring; a model of the rules is advanced beside the real service and compared at the end; the test counts how often each situation was reached and fails if one never was; a planted bug is caught | property test, integration | the model is the author's reading of the rules |
| Compose file | YAML parses; every dependency resolves | static check | **never started** |
| Load test | the tool works (smoke test); one scaled-down run of result lookups on the in-process stack: about 310 to 380 a second per process, flattening from 8 to 32 users (`tools/bench-lookups.ts`; table and caveats in docs/operations.md) | integration, measured once | the Compose stack; real PostgreSQL and Redis; cold-cache lookups; the 20-lakh-in-an-hour figure is arithmetic |

## Scenario status

| # | Status |
|---|---|
| 1 Payment | implemented, integration-tested |
| 2 Allocation | implemented, integration-tested at small scale; 9 lakh not run |
| 4 Admit cards | implemented, integration-tested at small scale |
| 5 Photo change | implemented, integration-tested |
| 7 Hub upload | implemented, integration-tested |
| 9 Objections and refunds | implemented, integration-tested |
| 10 Key revision | implemented, integration-tested |
| 13 SMS to 9 lakh | implemented at 400; the 9 lakh figure is arithmetic only |
| 3 Centre cancellation | implemented, integration-tested at small scale |
| 6 Admit-card queue under load | implemented, integration-tested at small scale |
| 8 Review queue | implemented, integration-tested |
| 11 Scoring worker crash | implemented with a scaled-down re-score (a thrown fault, not a killed process) |
| 12 Result day | implemented: embargo, simultaneous visibility, lookups with the scoring services stopped (test hook, or `--stop-scoring` with real containers); the 20-lakh load is not reproduced |
| 14 Corrected revision | implemented, integration-tested |
| 15 Offline attendance | implemented, integration-tested |
| 16 Corrupt sheet | implemented, integration-tested |
| 17 Event versioning | implemented, integration-tested |
| 18 Merit list rebuilt | implemented, integration-tested |

All eighteen scenarios have a runner entry and an automated test. Every one passed in-process at a small scale; **none has
been run against the Docker Compose stack, and none at the brief's scale**. Scenarios 7 and 10 still cannot share one stack
(see the README).

## Known limitations

- Nothing has been run on a container runtime; the RabbitMQ adapter, Redis stores, S3 adapter and Compose file are
  untested against the real servers.
- No scenario has been run at the brief's scale.
- A worker "kill" in tests is a thrown fault with redelivery, not a killed process.
- Candidate shift for objections is trusted from the candidate.
- The department list and secrets are demo-grade; there are no per-department logins.
- `drizzle-kit` (development only) carries a moderate advisory through an old `esbuild`.
- An allocation run is not split across workers.
- No waiver approval workflow (a person grants it); no OTP; no real contact details.
- Candidate and staff logins are limited per address and per applicant, in memory in each process: several copies of the registration API each keep their own count. A candidate can be locked out for ten minutes by someone guessing their ID.
- Orphaned card files are reported, not deleted.
- Every result lookup reads the list of live revisions from the database before it uses the cache, so the cache does not remove that query (see docs/operations.md).
- The notification pipeline's own throughput was not measured, and one 100-a-second SMS line cannot meet the 30-minute target for 9 lakh (docs/operations.md).
- Fee refund of a `conflicting-transaction` payment is manual.
- The web interface has no automated tests.
- Attendance has no screen: centres report through `POST /api/centre/attendance` (hub or controller token).
- An outage of "a day" for a department is represented by retries, a parked notice and a manual redelivery; no scenario waits a day.
- Scenario 17 can only count dead-lettered messages when RabbitMQ's management API is reachable (`RABBIT_MGMT_URL`, set in Compose); otherwise it says so.
- A department notice goes to every active department: the model has no link between a department and its posts, so "affected" means "told about every revision".
- A candidate marked absent after their result is published is only reported (audit alert); a person decides what to do.

## Use of AI

The code, tests and documents were generated with an AI coding assistant (Claude) working from the assessment brief.
Checks applied: type checking, linting, the tests above (including an independent exhaustive-search allocator and an
independent marks calculation written separately from the code under test, though by the same assistant). Human
review is still to be recorded here: **the author must add, in their own words, what they read and ran themselves
before submitting** (the brief asks for this). Things worth stating if true: that the scenario runner was run against the
Compose stack, which scenarios were run, and which design decisions above they agree or disagree with.
