# Delivering a browser download to Files

## Decision

An agent asks for one file with `browser_click(download: true)`. A person who
can control the session and write Files can arm the next click in the browser
bar. The control is in the session when the picture is in a separate window.
A share link grants no transfer rights. The hub chooses the transfer ID and
records the session, owner, lease and principal before asking the supervisor
to arm. The browser has one slot across all clients.

A trusted click in the selected document starts the watch for a response.
A frame in that tab and a directly opened tab belong to the click too.
A second agent click or a new main document ends the wait. A viewer can
open a menu and then select an export within the original time limit.
The supervisor marks the original file response as an attachment before
the PDF viewer can open it.
Chromium stages the bytes and reports completion. A regular HTML navigation
is left alone. This preserves POST bodies, cookies and
responses from a service worker. For exports built by the page with `blob:` or
`data:`, Chromium supplies the completed file. The supervisor uses the
clicking frame's origin and the same staging location and size limits.
Reading these URLs in the hub would require moving page-local data out
of its browser context. Neither URL is stored in transfer history.

The browser allows 60 seconds for the start and two minutes from the first
byte. It stages the first file on a 64 MiB memory volume and counts bytes
even without a response length. Staged bytes count towards the browser
container memory limit (2 GiB by default). It counts additional files seen during
capture, including a short settling interval of 300 ms. A later independent
download cannot be attributed to that click. The transfer limit is 50 MiB.
Files can impose a smaller limit. A native download must have the expected
browser-generated ID in that click's temporary directory. No path reported
by a page or another client is used as a source.

## Temporary files

Chromium can finish file work after a transfer ends. The supervisor clears
old staging directories at startup and before a transfer. After each transfer
it checks once a second for ten seconds and retries failed removals until
they succeed. Each removal skips the current transfer, including while its
file is being read. Only one sweep runs at a time.

A longer wait before the next click would delay every download and still
leave files behind if there is no next click. A permanent timer would also
wake idle browsers.

## Completion

The lease callback streams the bytes to the hub. One conditional database
update claims the transfer across replicas. The hub checks access again,
reserves a new Files ID, records it, streams the bytes and checks the lease
and access again before completing. Files validation, quotas and storage
apply. Routines need object storage. The Ready state in Files determines
completion, including when a response was lost. Stopping a browser ends
unfinished transfers. The user can retry with a new click. The local copy
can be retried separately with `browser_download_status` and the transfer ID.

Recent status is kept separately from the conversation. The viewer and
tools can see up to 25 recent transfers, including only the latest reminder. Removing the session or changing
the owner clears transfer history. This does not change Files retention.

A site can put sensitive data into file bytes, including text entered by
name. As with screenshots, page text masking cannot protect that content.
Only save files from a trusted source. The tool treats names and content as
untrusted data and gives no instruction to run or unpack a file. Files owns
its previews. HTML stays opaque and SVG follows the Files image rules.

## Alternatives considered

- A shared directory would couple pod lifetimes and bypass Files quotas.
- Reading to the end of a response stream gives no separate completion
  result. Chromium's download manager also checks HTTP framing.
- Watching a folder cannot establish which click produced a file or that the
  browser has finished writing it.
- Repeating the request from the hub loses browser state and could repeat a
  form submission.
- Saving every unsolicited download would let a background page fill Files.
- Retrying a click after a failed local copy could duplicate a purchase or
  report. Retrying the Files lookup is sufficient.

A progress callback carries the proposed name and origin once the browser
recognizes a file. This lets the viewer leave the armed state even when a
large body is still arriving. The hub records the smaller of the configured
Files limit for that type and storage backend and the browser ceiling. A
failure before storage can then explain the applicable limit. A lost
progress message does not prevent the final stream from claiming the ticket.

## Embedded portals

A viewer can open a menu and choose an export inside an embedded portal.
Chromium may run that page in another process. The supervisor follows the
selected tab's frame tree and listens for clicks and document responses in
each attached frame. A context number is local to its debugging session,
so both identifiers must match. A frame that disappears during setup does
not prevent a download from the other frames.

Watching every frame in the browser would include unrelated tabs. Watching
only the top document misses clicks in an embedded portal, and listening
only for completed downloads misses inline PDFs opened by the viewer.

## Frames and navigation

The selected document's click covers document navigations that begin after
it in that tab. A form may target an existing hidden frame, a sibling or
the top page. Restricting capture to newly created frames would lose those
exports. A navigation already underway when the person clicks is outside
that window.

An ordinary document commit in the clicked frame consumes the click. A new
document in another frame removes that frame from the candidates. An
attachment has no document commit. Chromium does not always distinguish a
portal export from a simultaneous automatic navigation in the selected tab.
An unrelated frame navigating directly to an attachment during that window
can therefore supply the first file. The one-file limit and Files checks
still apply. Check the name and site in the conversation.

Removing a dialog frame ends its click. The parent can start a navigation
within 250 ms of removal because a single export handler often closes the
dialog and starts the file in either order. The interval applies only to
starting a navigation. A response to an eligible request can arrive later,
within the usual time limits. Redirects keep the original navigation. A
new navigation in that target needs its own eligible start. Replacing the document in place has no grace
period. Waiting for the parent to render or load a new document would give
unrelated frames too much time to claim an export.

## Local PDF previews

Some portals use a local object URL to show a PDF in a new tab. Chromium
does not send a document response for the supervisor to turn into an
attachment. For a popup opened by the counted click, the supervisor waits
for a committed PDF with a blob URL on the clicked frame's exact origin.
An initial blank page can precede it. The isolated click listener's document
can ask Chromium to download that object once as `document.pdf`. The
synthetic link does not count as a trusted click. The native transfer
must match the object URL and frame. The preview stays open.

An ordinary HTML document is left alone. A revoked URL can fail even
though the tab already received the bytes. Reading the viewer's rendered
text or printing it would change the original invoice.
