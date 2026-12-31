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
