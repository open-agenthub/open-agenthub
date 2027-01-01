# Files visibility belongs to the viewer

A presentation is shared session state. Replaying it on mount used to undo a local close.
Store explicit open and closed choices in browser storage by viewer and session, leaving
the initial presentation behavior intact until the viewer chooses. Link visitors share
a browser-local preference for the session so no access token becomes a storage key.
If storage is unavailable, the mounted pane still honors the choice.

Keeping only a component flag loses it on navigation. Dismissing the presentation on
close would change what other viewers see and would require write access. A revision
marker would let the next file interrupt someone who closed the pane.

## When a file was last changed (#1115)

Each row says when its file was saved, and the line above an open file says it to the second. A stored file
never changes, a new version is a new file, so this is the time of its last change. The hub sends one value,
`savedAt`: when the upload was complete, or when it began if that is missing. The browser writes it in the viewer's time
zone and language. The newest file comes first, and it is also the one that opens.

The list beside a preview leaves about 100 px for this line. So a file from today shows its time, one from the last half
year day and time, and an older one the date with its year. When both do not fit, the size goes, and when the time alone does not fit, it wraps. It is never cut off. The exact time is
a tooltip for a mouse. With the keyboard it takes the place of the short one on the focused row. Touch has neither; a
tap opens the file and shows it there.

Rejected: the time the original file was changed on somebody's computer. It is not stored, a browser reports whatever the
computer says, and a file copied a year ago would stand below one that was uploaded before it. Rejected: a bubble
of our own for the exact time. In a list this narrow it covers the next file.
