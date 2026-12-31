# The model beside the composer

Keep the launch setting and the agent's observation separate. Showing only the setting
misses changes inside the terminal and fallbacks. Writing observations into the setting
would change a later start and turn a display value into an instruction.

The runtime sends a bounded id to the authenticated session callback. The hub validates it
against the catalog id syntax. A nullable session column travels with the existing session
reads. A write checks the callback token and scheduled run again. A new launch clears the
observation, and older runtime images can continue to use the launch setting.

Use native main-conversation records after launch. Read only a bounded tail of changed files,
reuse the root-session query for OpenCode and follow the main session index for OpenClaw.
Confirmations from live switches take precedence over older records. A terminal change may
take until the next answer. The CLI cannot prove an endpoint's internal routing.

We rejected inferring models from screen text, which includes conversation content, and
from the default in a catalog, which need not match a running session. Cursor stays on the
chosen value or CLI default until there is reliable evidence. Labels come from the catalog.

Ordinary resume can reuse a callback token. Pair it with the pod's existing start id,
stored before creation and matched again in the update. For routines, use the current
run check and test the recorded run in the update. A signed-in viewer gets the observation
alongside shared session data. Anonymous link views have no picker and omit it.

The launch choice and the active model can both be useful. In restart mode mark a pending
choice separately. A choice is redundant only when it is already saved and no observation
contradicts it. Otherwise a person could neither pin the default nor undo a pending change.

## Hint at a newer model (#998)

When the account's list holds a newer model of the reported model's family, the button gets a
small mark, and the picker one entry above the list. Nothing switches by itself. A missing hint
costs a look at the picker, a wrong one moves a running conversation to a model nobody meant, so
every doubt means no hint:

- Only `claude-<family>-<version>` and `gpt-<version>-<family>` are compared. Other vendors' names
  do not say reliably which part is the version. A suffix such as `-fast`, `[1m]` or `-preview`
  is another variant, not a newer model.
- Only a list the service gave this account counts. API-key logins and OpenCode list what the CLI
  ships, which the key may not be allowed to use, so they get no hint. Neither does an endpoint.
- The agent reports a 1M-context variant under its plain id. A session started on one gets no
  hint, because the switch would quietly take the larger context away. A variant chosen later in
  the terminal cannot be seen.
- The list belongs to the account the session was started on. A new start drops it at once and
  ignores answers still on their way. The mark needs a known account. Collaborators are not told it,
  and a tab that slept through a restart could compare with another account's list, so they get no
  mark. The entry in the picker always waits for the list read for that opening. Telling every
  reader when a session was started, only for this mark, was rejected.
- A choice waiting for the restart is a decision already made; the hint does not argue with it.

A failed request takes away the list and the hint, never the button: it stays on the reported model
and offers to read again.

Rejected: comparing in the hub. The list, the report and the right to switch are all in the
picker already, and a second copy could disagree with what it shows. Also rejected: the order or
the descriptions of the list ("previous generation"), which are texts for people and change with
each CLI version.
