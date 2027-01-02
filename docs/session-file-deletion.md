# Deleting a session file

The Files pane lists a session's files; #74 adds a way to remove one. This records the choices
behind it.

## Two requests, not one

| Request | Takes | Who |
|---|---|---|
| `DELETE /api/sessions/{id}/files/{fileId}` | a completed (`Ready`) file | anyone who may write files: the session owner and collaborators |
| `DELETE /api/sessions/{id}/files/{fileId}/upload` | a reservation that never completed (`Reserved`, `Uploading`, `Failed`) | the user who reserved it, or the session owner |

Before, one `DELETE` took a file in any state. The upload queue used it to give up a
reservation when the user removed a row mid-upload, and it was the only way to delete anything
else. **The alternative was to keep the one request and widen its permission.** Rejected, because
the two actions need different rules. Giving up a reservation is housekeeping for the uploader's
own upload. Deleting a file removes something the whole session uses. A collaborator who could
delete through the "cancel" path could also pull a reservation out from under an upload that the
agent or another collaborator still has in flight. And a stale cancel from a composer (an id
whose upload has since completed) would silently destroy a file the session now owns.

Each request now refuses the other's state with a 409 that names it: `file_upload_pending` when
a delete hits a reservation, `file_upload_complete` when a cancel hits a completed file. The
upload queue cancels a row that has not completed and deletes one that has. One race is left:
the user removes a row while its `complete` call is in flight, and `complete` wins. The cancel
then answers `file_upload_complete`, and the queue deletes the file, because removing it is what
the user asked for.

## Who may delete

The session owner and collaborators (`SessionAccessRules.CanWriteFiles`). **The alternative was
owner-only, which the old route had.** A collaborator can already upload, present and dismiss
files, so owner-only let them fill the session's file quota but not clear out a wrong upload.
Viewers get 403. Share links have no delete route at all, for either role; the shared file
controller is read-only, and a test pins its action list. Users without access get 404, as
everywhere else.

Without an Enterprise licence, shares do not resolve (`SessionAccessService`), so only the
session owner can delete. The route and the service are open-core. Only the collaborator role
depends on the Enterprise sharing.

## What a delete removes, and what it does not

Removed:

- the registry row, moved to `Deleted` first. That transition is the commit point: once it lands,
  nothing lists or serves the file. A storage error afterwards is logged and leaves bytes behind,
  never a listed file whose content is gone.
- the bytes: the object in object storage (`DeleteObject`), or, for pod storage, the copy the
  session agent keeps for the backend, if the pod is running.
- an active presentation of the file, which is dismissed for everyone.
- the document's converted Office preview. The preview is listed like any file but belongs to its
  document, whose preview pane fetches it by id, so it goes with the document. Deleting the
  preview on its own is refused (`file_is_preview`) while its document exists, and the pane does
  not offer it. If the document is deleted while its preview is still converting, the worker
  deletes the finished preview.

Not removed:

- copies outside the registry: a file the agent wrote and then uploaded stays in its workspace,
  and sibling sessions keep copies they already fetched with `fetch_project_file`. They stop
  seeing the file in `list_project_files`. The confirmation says so for a session in a project.
- earlier object versions or backups. On a bucket with versioning, `DeleteObject` without a
  version id adds a delete marker and keeps the old versions; the operator's lifecycle rules
  decide when those go.

## The confirmation lives in the row

**The alternative was `confirm()`.** Rejected. A native dialog blocks the whole tab, the
session's live updates included. A host that embeds the page can also refuse it, and then
`confirm()` returns false and the button silently does nothing. The row shows what will happen
(presentation dismissed, preview taken along, project sessions losing sight of it) and asks for
a second click. Escape or Keep closes it.

## When the agent deletes its own files (#1186)

The authenticated session callback accepts 1–50 explicit ids. The registry checks
the session and owner and requires both creator and source to equal `agent`.
A login name alone or a filename cannot establish origin. Existing rows without
both markers are ineligible. A browser download, chat attachment, another
session's file and a generated preview cannot be targeted. Fetching a project
file makes a local copy. Explicitly uploading that copy creates a separate file.

Each id has its own transaction and result. Ready and Failed rows qualify.
Reserved and Uploading files are still in flight and expire through the sweep
after the reservation period (15 minutes by default). Failed rows otherwise
keep a slot until cancellation or session cleanup. A document undergoing preview
conversion can be retried after conversion. A finished preview goes with its
document. Showing either prevents agent deletion until the presentation ends.

A presentation holds a shared lock on the selected file through the upsert.
Deletion locks the document and its preview before a fresh statement checks
the presentation and marks the files deleted. Checking only at the controller
would let another replica present a file in between. The old hub does not take
the shared lock, so the two-way ordering guarantee requires all hubs updated.

The stored object is removed immediately after commit, on a best-effort basis.
A storage failure can leave bytes behind. The file is already inaccessible
through Files and there is no undo. Deletion does not recall copies already sent.

Two nullable columns on the source row record the batch and time. Old projections
and inserts keep their original column list. Deletion rows have no time-based
purge. The history lasts as long as those rows and is available only through the
session's file read permissions. Removing the session ends access. Account purge
removes the rows. The event stream is only a wake-up signal, so it cannot serve
as the history. A second table would need separate access and cleanup rules.

The conversation shows each receipt for 24 hours so it does not follow every new turn. Files keeps the full history. Only the first ten shortened
names are displayed as text, with control and formatting characters removed.
The remaining ids let old attachment cards indicate deletion. The conversation
itself and previously delivered chat messages are not rewritten.

## Selecting several files

Files requests the slot count with the listing. The registry uses the same
state filter as reservation, so pending and failed uploads count even though
only Ready files have visible metadata. Counting visible rows would understate
usage. A second request could disagree with the list. Older clients still get
an array and newer clients omit quota information when a hub returns an array.

At 80 percent the count includes the configured maximum. Search still shows
matches. The owner or a collaborator can select several completed files,
review their names including any hidden by search and confirm once. Each
request uses the existing permission and preview checks. A bulk endpoint
would duplicate those checks. Sequential requests keep load bounded and
allow retrying only failed files.

Failed uploads occupy slots without appearing in the ready list. The existing
reservation sweep now expires failed rows 24 hours after creation and uses
the same storage cleanup as for abandoned uploads. This leaves time for an
agent to list and remove its own failed attempts sooner without keeping
unusable files indefinitely. The registry records creation time, not the
instant the upload failed.

Select all shown and Clear shown affect only deletable matches of the current
search. Clearing everything would silently change choices from earlier searches.
The confirmation lists every selected file, even one outside the current filter.
