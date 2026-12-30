# Session message queue (#873)

The dialog and conversation share one waiting list, one action component and one
per-message request state. Hiding a reminder from the timeline does not cancel
delivery. The queue therefore includes dismissed reminders. Messages already
submitted to the CLI can only interrupt it. Reposting their text would duplicate it.

The hub reads undelivered messages by owner and session. A recent history window
cannot answer this question because a burst of delivered messages can hide every
waiting row. Push looks up the same owner, session and message directly.

The delivery service holds the message row through a bounded pod call. The inbox
and other pushes skip locked rows. Only an acknowledged handoff marks delivery.
Marking before sending would lose refused messages. Marking after sending without
a lock let two tabs contact the pod and let the turn hook take the row during a push.
A process-local lock would miss other replicas. An acknowledgement lost after a
pod accepted a message remains ambiguous across failures.
