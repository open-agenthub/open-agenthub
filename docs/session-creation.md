# Creating a session once

Starting a session creates cluster resources and can cost money. The page that asks for it can lose the answer: the
connection breaks, a proxy gives up, the hub restarts. It then knew neither whether an agent was working nor whether
pressing Start again would start a second one (#946).

## One start, one key

- The page chooses a UUID for each start and sends it as `Idempotency-Key` with `POST /api/sessions`.
- The hub stores the key in `session_creations`, in the transaction that adds the session's row. There is a session for a
  key or no trace of it. Adding never overwrites: of two requests at once, on two hubs as well, the second gets the
  session of the first.
- `GET /api/sessions/created/{key}` answers with the session, 404 when there is none (yet).

| Repeated with the same key | Answer |
|---|---|
| Same content | The session that exists. Nothing is started again. |
| Other content | 409 `creation_changed`. The existing session stays as it is. |
| The session was deleted or handed over | 410 `creation_deleted`. It is never created again. |
| The first request failed | Tried again. A failed creation leaves no key. |

The key counts only together with its owner. The primary key is `(owner, key)` and every statement names both, so a key
somebody else used, by chance or on purpose, neither finds nor blocks nor changes anything of theirs.

From the moment the row is stored, the start no longer depends on the sender's connection. It has two minutes, and 20
seconds once the hub itself stops, so that a session does not stay at "starting" with nobody working on it.

Keys are kept for seven days and removed with the owner's next start. Requests without a key work as before.

### Rejected

- **An id derived from the request**: two equal tasks started on purpose would become one, and an id that can be
  computed lets others ask whether it exists.
- **The key as the session's id**: the sender would choose an id that appears in cluster names and links, and could
  meet another owner's row.
- **A column on `sessions`**: it goes away with the session, and a late repetition would create the deleted session again.
- **Insert or update**: a repetition would write over a session that is already working.

## Cancel in the web app

- **Before the session request leaves** Cancel stops the start. The check runs right before sending, because renewing
  the login can take a while. A project that was already created stays, and a message says so.
- **After that** the page stays open, says that it is too late, and offers to open the session once it exists.
- **Without an answer** the page asks for the key for about 15 seconds. When it still finds nothing it says that it does not
  know, keeps the key, and the next press repeats the same start. If the form was changed meanwhile and the first start
  had arrived, the page says so and starts nothing else until the button is pressed again.

Rejected: aborting the request, or deleting the session after a late Cancel. The request may have arrived, and the agent
may already have done something the person wants to see. Also rejected: sending the request again without being asked.
A hub from before the key ignores it, and during an update that would start a second session. For the same reason a press
of the button after "not known" can still start a second one while such a hub answers.
