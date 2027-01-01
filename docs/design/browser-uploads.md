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

The first delivery supports approval for this selection only. The next
file needs a new decision. A later change adds “This website for this
session”, never preselected. It covers future eligible requests including
those initiated by Collaborators. Owners can revoke it in browser settings.
It survives pause and resume, ends on owner change or deletion and does
not transfer to another session. Unattended routines need that explicit
grant. General auto-approval never grants permission to send files.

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
49 MiB total cap while reading. Record the ordered selection with sizes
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
as uncertain. Never reopen a claimed selection. The browser library
rejects in-memory files at 50 MiB combined, so the largest whole MiB
limit we can promise is 49. Use the displayed name for the media type.

## Alternatives considered

Keeping bytes in the hub during approval would tie delivery to one
replica and reserve memory while a person is away. Checking just a path
or size would allow different bytes under the same name. Sending files
one at a time would replace earlier selections. Replaying a selector
after a navigation could target a different form. Requiring a visible
file input would exclude sites that hide it behind a button or drop area.
