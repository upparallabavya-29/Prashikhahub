# 3-minute video: what the brief asks for

The brief (deliverable 7) asks for, in this order, in 3 minutes or less: **(1) your architecture, (2) one candidate from
application to published result through your events and queues, (3) scenario 4 or 11 run live with a worker killed and
the invariants holding. "Not a tour of screens."**

Upload to Google Drive or Loom with view access and put the link in the README. Open it in a private window to check.

Record the screen with Win+Alt+R or OBS. Large terminal font. Nothing else running on ports 3001-3006 and 4001-4005.

## 0:00 to 0:50. Architecture (show the diagram in docs/solution.md)

- Six services, each with its own database: Registration, Exam, Cards, Evaluation, Public, Notifications.
- They talk only through the message queue (RabbitMQ). Every change and its announcement are saved together
  (transactional outbox) and every receiver ignores repeats (inbox). That is why a crash cannot lose or double anything.
- Five simulators stand in for the gateway, scanning hub, SMS, WhatsApp and departments, and can be made to fail.
- Open docs/events.md for ten seconds: "every event has a version, a producer, consumers and retry rules."

## 0:50 to 1:50. One candidate, application to published result, through the events

Walk the chain, saying which event/queue carries each step. Show it in the code or events.md, then confirm with scenario 10,
which does the whole journey and checks it:

```powershell
powershell -File scripts/run-scenario-local.ps1 -Scenario 10
```

Say, following the chain:
1. Apply, then pay. Registration announces `applicants.eligible` only after the fee is confirmed, once.
2. Exam consumes it, allocates a seat, announces `allocation.seats`.
3. Cards consumes the seat, renders the admit card with a QR.
4. Hub uploads the answer sheet. Evaluation stores it once, scores it once.
5. Key corrected: affected sheets are re-scored under the new key version; first scores stay.
6. Publish only when everything is scored against the final key. Public gets the result; Notifications tells the candidate
   and the departments (`results.published`).

## 1:50 to 2:50. Scenario 11 live, a worker killed, invariants holding

```powershell
powershell -File scripts/run-scenario-local.ps1 -Scenario 11
```

While it runs say what is happening (scoring worker is killed halfway through re-scoring). When the output appears, point at:
- "no sheet was scored twice: 720 scores = 2 x 360"
- "every sheet is on record and has exactly one score per key version"
- "marks after the crash equal an independent calculation: 360 compared, 0 differ"

Be exact about what "killed" means here: on this machine it is a thrown fault with redelivery inside one process; on the
Compose stack it is a real process exit. Say that out loud.

## 2:50 to 3:00. Honest close

"All 18 scenarios pass at small scale with real HTTP and SQL. Not done: Docker Compose never run, 9 lakh scale not run."
