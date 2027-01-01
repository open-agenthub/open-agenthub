# Pausing and resuming another session

## Authority

A session may act on a descendant or another member of its own project. Both
sessions must still belong to the same person. A share, a similar name, a parent
outside the project and an empty project id confer no authority. The hub checks
both project settings. Owners may turn off agent controls in a project. The
setting starts enabled. Neither tool is on the self-service allow list.

The external tools have an owner and no calling session. The hub derives the
actor from the authenticated API token or approved client. The client cannot
supply an identity. Names and reasons are short quoted data for the person, never
instructions or tool results for another agent.

## Saving and retrying

The hub waits for an idle turn unless explicitly asked to interrupt. It checks
the session again under the lifecycle lock and requires a fresh, verified save
from the same pod. A previous archive alone cannot show whether the latest work
was saved. An old runtime unable to confirm the save needs a person.

Resume needs a saved conversation, except when the hub can prove the first
prompt never reached the agent. A missing transcript or an old error message
cannot establish that. A database reservation counts each distinct attempt,
including failed starts. Three attempts in a rolling hour exhaust the allowance
for that target across callers. Counting per caller would let a team keep a
restart loop going indefinitely.

## Pauses requested by people

An unknown pause and a pause from the script API count as a person's pause.
An external client asks the owner to resume in the page. A session can request
an owner decision. The hub names the target and the pause in the question. A
regular decision with the same wording cannot grant permission. Only the target
owner's answer counts, once, within ten minutes of answering. Changes to the
pause, ownership or project end the request. Auto-approval of the tool call
cannot substitute for the owner's decision.

## Idle turns and the last check

A quiet terminal can still have work in progress. For terminal sessions an
ordinary pause requires the end-of-turn hook and the same check for pending
input, work and open dialogs used for a provider change. A chat session uses
the existing idle check for updates. An explicit interruption still requires
a new save. The hub checks ownership and project settings after the save,
before stopping the pod, and records the pause while it holds the lifecycle
lock. On resume it repeats the check after storage and usage checks.

A definite rejection of the first pod creation or a failed pod that could
never run the agent can establish that the task never started. A timeout,
a missing pod or a missing transcript alone cannot. Once there is a saved
conversation the runtime must restore it. Falling back to the original task
could repeat work.

## Retries and limits

A caller that lost its reply can repeat the request ID to read its recorded
outcome. Changing the interruption flag does not turn a retry into a second
action. Use a new ID for a new attempt. The idle probe leaves the previous
save status alone. A pause ends the pod, including any background processes
a CLI left running after its turn. A conversation archive cannot restart them.

Cursor: not tested with a real conversation.

## Autonomous tasks

The current mode is visible through session_get. An autonomous driver takes
a task argument on every launch. Agent resume would give it the original
task again, even if the driver restores a conversation. Only a proven first
start that never reached the agent may be retried. An autonomous pause requires
explicit interruption because only the owner can subsequently resume it.
Conversion changes the mode, so a converted interactive session uses the normal
interactive restore without an initial task.
