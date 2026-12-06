# Events and queues

Everything that crosses a service boundary asynchronously is an event on one RabbitMQ topic exchange,
`parikshahub.events`. The routing key is the event type. The schemas live in one place,
[packages/shared/src/events.ts](../packages/shared/src/events.ts), and the queues in
[packages/shared/src/topology.ts](../packages/shared/src/topology.ts). This page is the readable copy of both.

Not every flow is an event. Three kinds of call are deliberately plain HTTP:
the payment gateway's callback and refund calls, the scanning hub's uploads, and the SMS, WhatsApp and department
calls from the Notifications service. They are listed at the end.

## Envelope

Every message has the same shape.

| Field | Meaning |
|---|---|
| `id` | UUID. Consumers use it to discard repeats. |
| `type` | Event name, also the routing key. |
| `version` | Payload version (a positive integer). |
| `occurredAt` | ISO time at which the producer created it. |
| `producer` | Service name. |
| `traceId` | Taken from the request or message that caused it (`x-trace-id`); the same ID shows in every log line along the way. |
| `payload` | Defined per event below. |

Rules for change:

- Payload schemas ignore fields they do not know, so a consumer survives a producer that adds a field.
- A change that is not additive needs a new `version`. Producers publish the latest version; consumers accept every version in
  the catalogue, so old and new producers can run side by side during a deployment. Only `applicants.eligible` has two versions so far.
  Scenario 17 runs both shapes interleaved on the same queues, then adds a version nobody knows and a damaged payload: Exam uses only
  the fields common to both, Cards and Evaluation take a version 1 message as "no profile yet" and wait, and the two unusable
  messages are dead-lettered without holding up what follows. `packages/shared/test/events.test.ts` pins the rules.
- An unreadable message, an unknown type or version, or an invalid payload can never succeed. It is a *poison message*:
  it goes straight to `<queue>.dead`, with the reason in the `x-error` header, and is not retried.

## Delivery guarantees

Delivery is **at least once**; the effect is **exactly once** because both ends are idempotent.

**Producer: transactional outbox.** A service writes the event to its own `outbox` table in the same database transaction
as the change it announces (`enqueue`). A relay (`relayOutbox`, every 250 ms when idle) reads unsent rows in order with
`for update skip locked`, publishes to RabbitMQ with publisher confirms and persistent messages, then marks them sent.
If the process dies after publishing but before marking, the batch is published again. The state change and its
announcement can never disagree, and the relay is safe to run in several copies.

**Consumer: inbox.** `consumeOnce(consumer, messageId, apply)` inserts `(consumer, messageId)` into the service's `inbox` table and
applies the effect in the same transaction. A repeat inserts nothing and does nothing. Where an effect is naturally idempotent
(a version compare-and-set, an upsert) the inbox is an extra guard, not the only one.

**Broker.** A failed handler is acknowledged only after a copy is sent to the right retry queue, so a crash in between
duplicates the message and never loses it.

## Events

"Consumers" lists queues; the service that owns the queue is the first word of its name.

### `applicants.eligible`

An applicant has paid, or been waived the fee, and may take the exam.

| | |
|---|---|
| Producer | Registration. In the transaction that confirms a payment (one applicant), and in the bulk announcement `POST /api/admin/eligibility/announce` (up to 1,000 per message, resumable, see below). |
| Consumers | `exam.eligibility`, `cards.subjects`, `evaluation.subjects` |
| Versions | **1**: `applicants[]` of `{ applicantId, appliedAt, preferences[3], needsGroundFloor, needsScribe }` (1 to 2,000). **2** (current): adds `fullName`, `dateOfBirth`, `photoVersion` to each applicant, which cards and evaluation need. |
| Effect | Exam stores the candidate for allocation. Cards creates the card record. Evaluation records the subject (date of birth for tie-breaks). |

### `applicant.photo-updated`

| | |
|---|---|
| Producer | Registration, in the transaction that stores the new picture. Sending the same bytes again produces nothing. |
| Consumers | `cards.subjects` |
| Version 1 | `applicantId`, `photoVersion`, `photoKey` |
| Effect | Cards raises the desired version of that one card and queues it on the **urgent** lane. |

### `allocation.requested`

| | |
|---|---|
| Producer | Exam, when a run is created. |
| Consumer | `exam.allocation` (one at a time) |
| Version 1 | `runId` |
| Effect | The worker computes the allocation. A run that has left `requested` is not computed again. |

### `allocation.published`

| | |
|---|---|
| Producer | Exam worker, in the transaction that makes the run the active one. |
| Consumers | None. It is an audit and integration point. |
| Version 1 | `runId`, `outputHash` (SHA-256 of the full allocation), `applicantCount` |

### `allocation.seats`

| | |
|---|---|
| Producer | Exam (`emitSeats`). Seats of the active run, paged by applicant ID, 1,000 a message (the schema allows 2,000). |
| Consumers | `cards.subjects`, `evaluation.subjects` |
| Version 1 | `runId`, `runSeq`, `seats[]` of `{ applicantId, centre, shift, seatNo }` |
| Effect | Cards fills in centre and shift and queues the card (bulk lane). A seat from a run that is no longer the newest (`runSeq` lower) is ignored. A replaced seat makes the old card stale (`admitcard.invalidated`). Evaluation learns each candidate's shift. |

### `allocation.centre-cancelled`

| | |
|---|---|
| Producer | Exam (`emitCancellation`), in the same transaction as the cursor that records how far the news has been announced, right after `allocation.seats` for the same movers. Pages of up to 500 movers. |
| Consumers | `notifications.seats` |
| Version 1 | `runId`, `runSeq`, `centre`, `reason`, `moves[]` (1 to 1,000) of `{ applicantId, fromCentre, fromShift, toCentre, toShift, seatNo }` |
| Effect | Notifications makes one seat-change notification per mover. The key is (candidate, kind, run), so a repeated event makes no second one, and the delivery row is unique per channel. Seat changes are not held and go ahead of result messages (priority 20). The new seat itself reaches Cards and Evaluation through `allocation.seats`. |

### `attendance.recorded`

| | |
|---|---|
| Producer | Exam (`POST /api/centre/attendance`), in the transaction that stores the marks. Only candidates whose believed state changed are announced. |
| Consumers | `evaluation.subjects` |
| Version 1 | `records[]` (1 to 1,000) of `{ applicantId, status: present or absent, markedAt }`, where `markedAt` is when the invigilator made the mark |
| Effect | Evaluation keeps the mark with the newest `markedAt` per candidate and ignores any older one, so late, repeated or reordered messages cannot matter. A candidate who is now absent has their sheet held back (flagged, not scored, left out of normalisation); one who is present after all gets it back and it is scored once. Candidates are serialised by an advisory lock shared with ingestion, so a sheet arriving at the same moment cannot slip through. |

### `cards.render-bulk`

| | |
|---|---|
| Producer | Cards (`POST /api/admin/cards/generate`, and the seat handler). Chunks of 100 cards by ordinal. |
| Consumer | `cards.render.bulk` (one at a time, pausable) |
| Version 1 | `fromOrdinal`, `toOrdinal` |
| Effect | Renders every card in the range whose desired version is above its ready version. Repeating a chunk finds nothing to do. |

### `cards.render-urgent`

| | |
|---|---|
| Producer | Cards, when one candidate's card must be replaced (photo changed, seat changed). |
| Consumer | `cards.render.urgent` |
| Version 1 | `applicantId` |

### `admitcards.ready`

| | |
|---|---|
| Producer | Cards, in the same transaction that marks the cards ready (only if each is still the desired version). |
| Consumer | `public.cards` |
| Version 1 | `cards[]` (1 to 500) of `{ applicantId, version, objectKey, centre, shift, maskedName }`. `maskedName` is initials only. |
| Effect | The public read model can now say "ready" and verify the QR code without calling Cards. |

### `admitcard.invalidated`

| | |
|---|---|
| Producer | Cards, when a card is superseded (new photo, new seat) or withdrawn. |
| Consumer | `public.cards` |
| Version 1 | `applicantId`, `version` (the version that is now invalid), `reason` |
| Effect | The QR code of the old version answers *replaced* from then on. |

### `scans.batch-uploaded`

| | |
|---|---|
| Producer | Evaluation, once, when the last file of a batch has been received and checked against the manifest. |
| Consumer | `evaluation.ingest` |
| Version 1 | `batchId` |
| Effect | Registers each sheet exactly once by sheet ID, classifying it as new, duplicate, corrupt, unreadable, flagged or conflicting. |

### `scoring.requested`

| | |
|---|---|
| Producer | Evaluation: when a key release is created (chunks of 2,000 sheets), and when ingest adds sheets while a release exists. |
| Consumer | `evaluation.scoring` (2 at a time) |
| Version 1 | `releaseId`, `fromOrdinal`, `toOrdinal` (half-open range of sheet ordinals) |
| Effect | Writes one score per sheet and key version. A score that already exists is not written again, so a repeated or crashed chunk is harmless. |

### `results.revision-published`

| | |
|---|---|
| Producer | Evaluation, when a revision is scheduled. Announced in pages of up to 500 results by applicant ID, resumable (see below). The revision is announced as soon as it is scheduled, **before** its minute; the readers hold it back. |
| Consumers | `public.results`, `notifications.results` |
| Version 1 | `revision`, `publishAt`, `reason`, `total` (results in the whole revision), `results[]` (1 to 500) of `{ applicantId, dateOfBirth, shift, rawQuarters, normalised, rank, correct, wrong, blank, releaseId, explanation? }` |
| Effect | Public stores the pages and serves the revision only when `now >= publishAt` **and** it holds `total` results. Notifications creates one held notification per candidate and releases them on the same two conditions. |

## Queues

For queue `q`, a failed message waits in `q.retry.<ms>` (a queue whose messages expire back into `q`) and, after the last delay, ends in `q.dead`.
The attempt number travels in the `x-attempt` header.

| Queue | Events | Prefetch | Retry delays | Why |
|---|---|---|---|---|
| `exam.eligibility` | `applicants.eligible` | 4 | 1 s, 5 s, 30 s, 2 min | |
| `exam.allocation` | `allocation.requested` | 1 | 5 s, 30 s, 2 min | One run at a time. |
| `cards.subjects` | `applicants.eligible`, `allocation.seats`, `applicant.photo-updated` | 4 | 1 s, 5 s, 30 s, 2 min | |
| `cards.render.bulk` | `cards.render-bulk` | 1 | 2 s, 10 s, 1 min | Heavy lane; can be paused. |
| `cards.render.urgent` | `cards.render-urgent` | 4 | 0.5 s, 2 s, 10 s | Replacement cards; never waits behind the bulk lane. |
| `evaluation.subjects` | `applicants.eligible`, `allocation.seats`, `attendance.recorded` | 4 | 1 s, 5 s, 30 s, 2 min | |
| `evaluation.ingest` | `scans.batch-uploaded` | 2 | 2 s, 10 s, 1 min | |
| `evaluation.scoring` | `scoring.requested` | 2 | 2 s, 10 s, 1 min | |
| `public.cards` | `admitcards.ready`, `admitcard.invalidated` | 8 | 1 s, 5 s, 30 s, 2 min | |
| `public.results` | `results.revision-published` | 4 | 1 s, 5 s, 30 s, 2 min | |
| `notifications.seats` | `allocation.centre-cancelled` | 4 | 1 s, 5 s, 30 s, 2 min | Seat changes are urgent and must not wait behind result notifications. |
| `notifications.results` | `results.revision-published` | 4 | 1 s, 5 s, 30 s, 2 min | Its own queue so that a slow notifier cannot delay the public read model. |

Every process declares all queues before it publishes, so an event is never routed nowhere because its consumer has not started.
A queue can have several consumer processes; RabbitMQ shares the messages and the inbox makes any repeat harmless.

### Priority lanes

Priority is by **separate queue and separate consumer**, not by message priority, so a lane's slowness cannot touch another's.

- Cards: `cards.render.urgent` and `cards.render.bulk`. The bulk lane also checks the flag `pause:cards.bulk` before each chunk
  (`POST /api/admin/cards/lanes/bulk`); the urgent lane ignores it.
- Notifications: each channel is its own sender with its own rate and its own pause flag, `pause:notify.sms`, `pause:notify.whatsapp`
  (`POST /api/admin/notifications/lanes/{channel}`). Messages are never dropped by pausing; they stay queued.

### Back-pressure

- **Prefetch** caps how many unacknowledged messages a consumer holds. A slow consumer simply takes fewer; the rest wait in the broker,
  not in memory.
- **Announcements are paged and cursor-driven** rather than one huge message: pages of 500 to 2,000 items, produced only as the
  previous page is committed.
- **Vendor limits are obeyed, not fought.** On a 429 from the SMS vendor the sender honours `retry-after`, does not count the try, and
  slows its own rate.
- **Hand brakes** (the pause flags above) let an operator stop a lane under load and restart it later without losing anything.

## Cursor-resumable announcements

Two announcements are too large for one transaction and must survive a crash halfway. Each keeps a durable cursor, advanced in the
**same transaction** that writes the page to the outbox, so the page and the cursor cannot disagree.

| Announcement | Cursor | Where | Sweeper |
|---|---|---|---|
| Seats of the active run (`allocation.seats`) | last applicant ID sent, on `seat_publications` (`done` when the last page is shorter than a page) | Exam | Exam runs a periodic sweep over unfinished publications and carries on. A newer run supersedes an unfinished one. |
| Result revision (`results.revision-published`) | `emitCursor` on the revision | Evaluation | Evaluation's periodic sweeper finishes any revision whose announcement was interrupted. |
| Eligible applicants (`applicants.eligible`) | `eligibilityAnnounced` flag on each applicant | Registration | Repeating `POST /api/admin/eligibility/announce` picks up whoever is still unannounced. |

Because every consumer is idempotent, a page announced twice (crash after the transaction but before the sweeper learned of it) changes nothing.

## Trace IDs

An HTTP request gets `x-trace-id` (taken from the caller or created). The outbox copies it into the envelope; the consumer runs
its handler inside that trace, so logs of the producer, the broker hop and the consumer share one ID. A failed message keeps the
envelope unchanged, so the trace survives retries and the dead-letter queue.

## Dead letters

`<queue>.dead` holds poison messages and messages that used up every retry. Nothing reads it automatically; it is for a person.
Move a message back to its main queue with the RabbitMQ shell or management UI once the cause is fixed; the inbox makes the replay safe.
Watch the depth of every `.dead` queue; any non-zero depth is an alert (see [operations.md](operations.md)).

## Calls that are not events

| Call | Direction | Why not an event |
|---|---|---|
| `POST /api/payments/callback` | Gateway to Registration, signed with `x-gateway-signature` (HMAC-SHA256 hex of the exact body) | The gateway is an outside system with its own retries; it may repeat or delay the call. The handler is idempotent on the order ID. The simulator retries a non-2xx answer after a minute of its own clock. |
| `POST /charges`, `GET /charges/{orderId}` and `POST /refunds` | Registration to Gateway | A question or a request needing an answer. Refunds carry an ID the gateway honours once (`RFD-<id>`), so an unanswered request can be repeated. |
| Scanning hub uploads | Hub to Evaluation | Large files, resumable per file against a manifest of checksums. The event `scans.batch-uploaded` starts the next stage once the upload is complete. |
| SMS / WhatsApp `POST /v1/messages` | Notifications to vendor | Sent with `idempotencyKey = delivery-<id>`. Acceptance is not delivery; the vendor's receipt comes back at `POST /api/webhooks/{channel}/receipt` signed with `x-vendor-signature`. A message with no receipt in time is marked `unconfirmed` and falls back from SMS to WhatsApp. |
| Department notice | Notifications to each department | One signed notice per department and revision, sent at the announced minute, retried with backoff, then parked as `dead` for a person to requeue. The body is `{ noticeId, revision, publishAt, reason, candidates, correction, candidatesChanged, meritList }`: `correction` is true for every revision after the first and `candidatesChanged` is how many candidates' results it changed. See `webhooks.departmentNotice` in [openapi.yaml](openapi.yaml) for the signature recipe. |

## Adding or changing an event

1. Add the schema (or a new version) to `eventSchemas` in `events.ts`. Never edit a version that has been published.
2. If a new queue is needed, add it to `queues` in `topology.ts` with its prefetch and retry delays.
3. Produce it with `enqueue` inside the transaction of the change it announces.
4. Consume it with `consumeOnce`, or with a naturally idempotent write.
5. Add a row to this page and a test that delivers it twice.
