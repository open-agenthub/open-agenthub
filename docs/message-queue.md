# Session message queue (#873)

The dialog and conversation share one waiting list, one action component and one
per-message request state. Hiding a reminder from the timeline does not cancel
delivery. The queue therefore includes hidden hub messages. Dismissing a local
CLI reminder removes it from the browser even when the transcript never matches. Messages already
submitted to the CLI can only interrupt it. Reposting their text would duplicate it.

The hub reads undelivered messages by owner and session. A recent history window
cannot answer this question because a burst of delivered messages can hide every
waiting row. Push looks up the same owner, session and message directly.

A short database update claims a message for 60 seconds. Other pushes and the
inbox skip claimed rows. Holding a row lock during a pod request could exhaust
the connection pool. A local lock would miss other replicas. Only acknowledged
handoffs mark delivery, because marking first would lose refused messages.
Completion checks the claim ID so a late reply cannot settle a newer attempt.

An idle runtime can request its next turn while the push that announced it still
owns the row. When a next-turn take finds only pending rows, the hub makes up to
ten more attempts spaced 100 ms apart. A runtime-only retry would leave sessions
running the previous image waiting indefinitely. Ordinary empty polls return
immediately. A release later than this bounded wait still needs another take.

The runtime remembers the last 256 successful push receipts across CLI restarts.
A lost acknowledgement remains ambiguous after runtime loss, eviction of a
receipt or a subsequent inbox pull. Durable exactly-once delivery would require
the consumer to record consumption atomically with the effect of the message.

The dialog reads the composer's per-session maps by identity. Retrying a message
already in flight would risk sending twice. The composer alone advances its queue.
