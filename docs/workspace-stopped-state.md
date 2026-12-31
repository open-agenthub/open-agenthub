# Stopped sessions in the Workspace

The input area becomes a stopped-state bar for paused, finished, failed, stopped and scheduled
sessions. Workspace replaces its composer; Terminal shows the same bar below its replay. The
original bar above the conversation was rejected after owner feedback: it looked like another
notification while the disabled input still invited typing. A modal overlay was also rejected
because it obstructs saved work, especially on phones. Running and starting sessions retain existing queue behavior.

Resume follows management permission and the backend canResume flag. Shared-link viewers never
receive the action. Collaborators can write, but the resume endpoint resolves sessions by owner;
offering them Resume would fail. Broader lifecycle permissions need a separate backend decision.

No pause-cause metadata is persisted, so the notice does not infer owner or automatic pause
from timestamps. Startup failures keep the full diagnostic, but since #684 in the session's ⚠
problems indicator rather than as a panel above the conversation; autonomous runs retain the
interactive conversion card. The composer keeps drafts while unmounted; the stopped-state bar replaces input and its
"View failure details" opens that indicator. The autonomous continuation card lives in the same bottom area.
After running out of memory the bar shows the whole reason and, to the owner, "Change memory limit" beside
Resume. It opens Edit session at that field, which is folded away there. Rejected: a field in the bar
itself. The value has rules of its own (a limit above the request, the instance's maximum), and Edit
session already explains them.
At the hub's maximum a higher value is refused, so the hub writes another sentence there ("the most
this hub allows for a session") and the button is left out. The page shows it only for the exact
sentence that asks for a higher limit, so a reworded reason loses the button rather than offering one
that cannot work. Rejected: a new field with the maximum in every session answer, for this one case.
Resuming remounts the composer with its draft rather than silently queueing new messages.

## Verification

The browser proof uses the real session controller, session service and sharing access service,
with records seeded through the Postgres store and a rootless API server. Chromium at
1440 × 1000 and 390 × 844 verifies paused, failed, successful and startup-failed interactive
sessions, a finished autonomous run, and a paused legacy stream. It checks readable conversation
and terminal replay, input replaced by the bottom notice, the failure panel, conversion card, and owner
versus viewer/collaborator shared-link actions. The Resume button dispatches the existing resume
endpoint; the request is deliberately aborted before pod creation. No kubelet or real agent CLI
runs in this rig, so resumed workload delivery is not established by this proof.
