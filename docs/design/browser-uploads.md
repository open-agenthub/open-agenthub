# Browser uploads

## What the owner decides

A session agent can ask to send one selection of up to ten files to a
website. The owner sees a question in the session and in Needs you. The
card lists the file names and sizes, the exact website including any
nondefault port, and the field or button label marked as text from the
page. It says “The website receives the file at once. AgentHub does not
check its contents.” A chat notification links to AgentHub. Approval is
only available there, only to the current owner. A Collaborator can direct
the agent. Viewers and share links cannot request or approve uploads.

## B1. Permission for this launch

The owner can choose “Only this time”, “Allow until restart” or
“Decline”. One selection comes first in keyboard order. The broader choice
is never preselected. Explain that the page can pass the files on immediately
and that eligible later files go there without a question until the session
restarts. This includes requests initiated by Collaborators. Only the owner
can grant or remove permission, in AgentHub. General auto-approval and chat
notifications never grant permission.

Use the actual HTTPS origin from the browser, including its effective port.
Paths on that origin share permission. A different scheme, host, subdomain
or port does not. Loopback HTTP stays one-time only. Retain the original
field, site, file checks and limits for every selection. Each delivery leaves
a line with its website, masked names, sizes and outcome in the session.

Store a new permission ID in PostgreSQL for each owner, session, mode,
launch and origin. Show allowed websites by the browser with a Remove action.
Recheck the same ID at the delivery claim. Revocation cancels unclaimed uses.
A transfer already claimed can finish. Regranting cannot revive an old request.

A hub restart or reopening the browser leaves the list visible. A new
session launch clears it, including resume and a runtime update. Also clear
it on mode or owner change and deletion. Copies start empty. Keeping grants
across launches was rejected because a person could forget the earlier choice.

## What the browser checks

Accept HTTPS and loopback HTTP for local development. Use the actual
document origin. A displayed title or a field label cannot identify a
website. The agent names a snapshot reference to the file input or the
visible control that opens it. For a control, intercept the chooser from
that click and retain the actual input handle. An unsolicited chooser
does not select a file. Several files require a multiple input.

Bind the request to the owner, session, run, browser lease, tool client,
document and input. Recheck access, site and the original handle before
delivery. A replacement page or field ends the request with “The page
changed. Open it and ask again.” Close the card on expiry or failure.
Never retry an uncertain delivery. A page may start transmitting bytes
as soon as the selection changes.

## Files and replicas

Accept readable Files IDs from the session or regular workspace files.
Reject hidden paths, credential files, links and special files. Pin each
directory while opening the next component. Apply Files limits and a
50 MiB total cap while reading. Record the ordered selection with sizes
and SHA-256 digests. A decision expires after 30 minutes. Another replica
can claim the approved selection once and recheck the files. Read again,
count and hash the bytes during transfer and withhold the entire selection
from the field until every file matches. A mismatch reports “The file
changed”. No partial selection is sent.

Keep contents and workspace paths out of history. Mask names as for
downloads before storing display text. A transfer line shows direction,
files, sizes, website and outcome. Only authorized readers can open Files.

## Waiting for approval

Registration returns an ID immediately. Retry registration with the same
ID if the reply is lost. A status call waits for up to 30 minutes and
can start delivery only while the caller is still waiting. A single
blocking upload call could outlive a client timeout. The owner sees
“Approved, waiting for the agent” until a status call claims the request.
The agent can repeat a status check after a lost response or cancel an
unclaimed selection. A replacement client retires unapproved selections
because only the original process knows the workspace paths.

Delivery has a separate two-minute deadline. Allow one more minute for
the hub to record the outcome before reporting an interrupted transfer
as uncertain. Never reopen a claimed selection.

## Browser storage

The supervisor streams each selection to a private random folder under
`/data/uploads`, hashing as it writes. Separate directories preserve order
and allow repeated masked names. Directories use mode 0700 and files 0600.
Only after all hashes match does the local browser connection pass paths
to the original input handle. Chromium determines media types by name.

A page can retain a File after its input changes. Keep each selection
until the top document changes, the tab closes or the browser stops.
A same-document navigation keeps the files. Clear leftovers on startup.

The profile shares the disk-backed data volume, which has no size limit
in the chart. Downloads have a separate 64 MiB memory volume. Reserve at
most 100 MiB across 32 selections so two maximum selections fit and even
empty files are bounded. Check free space first and leave 16 MiB of
headroom. Refuse the next selection when full instead of removing files
that a page might still need.

## Alternatives considered

Passing in-memory data over the debugging connection makes large uploads
CPU intensive and rejects 50 MiB. Increasing the timeout would leave
both the memory cost and the size restriction in place.

Keeping bytes in the hub during approval would tie delivery to one
replica and reserve memory while a person is away. Checking just a path
or size would allow different bytes under the same name. Sending files
one at a time would replace earlier selections. Replaying a selector
after a navigation could target a different form. Requiring a visible
file input would exclude sites that hide it behind a button or drop area.

## B2. Routine ownership and run boundaries

Only the owner can edit the routine's list in AgentHub. Start empty,
including for copies. Allow exact HTTPS origins only. Neither a session
token nor an agent tool can edit it. The editor warns before saving that
switching off the browser clears the list. General tool approval and the
browser switch are separate from permission to send files.

Compare the origins the editor opened with the current ones under the
session lock before patching the Job template. Reject a missing or stale
comparison and return the saved list. A stale full replacement could
restore a website withdrawn in another tab. Switching off always clears
permissions. Refresh receipts when a routine reports activity and when
the page returns to the foreground. Watching phase alone misses entire runs.

Give each allowed origin a fresh ID. Keep the current IDs in PostgreSQL
and put their snapshot in the scheduled Job template. Read the actual
Job from the cluster when verifying the caller. The intersection with
the current IDs is the run's authority. A new Job sees additions. An
existing Job cannot gain a site, even after removal and re-addition.
Using the time of the first upload would extend a new permission to a
run that was already working. Comparing clocks on two servers would make
the boundary depend on clock skew.

Require the listed live Job, its unique running pod and that pod's own
running browser lease. Bind the receipt and claim to the session, owner,
run UID, pod UID, lease and permission ID. Recheck at claim. Reject late
calls and replacements without using the next run's browser. Keep the
same field, origin, digest and size checks as interactive delivery.
Missing approval means immediate refusal. Never queue a question for an
unattended run.

Give the browser tool process a fresh private output directory at startup
and name it in the upload tool description. Restarting that process gives
the run a new empty directory. File timestamps cannot establish provenance.
Reject multiply linked files even if the second name is outside the folder. Apply the same pinned directory
walk at request and delivery, reject links (including hard links), and
exclude Files IDs. This is a selection rule. A run can copy data that it
can already read. The editor must explain what the owner is allowing.

Keep masked file names, sizes, website and outcome on each run’s deliveries
in the conversation. Summarize counts by website and refusals for that
run in its report and any owner completion messages. A refusal before
selection has no verified website or names. Keep the reason for retries.
Only the tool adds its current output folder to the response. The run-end
summary stays fixed even if a delivery is confirmed later. Unconfirmed delivery
stays distinct from success. A refusal does not choose the run status.
The agent decides whether it can still finish the task.
