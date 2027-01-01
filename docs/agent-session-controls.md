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
