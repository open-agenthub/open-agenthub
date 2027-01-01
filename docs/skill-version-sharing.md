# Which versions of a shared skill people see

People a skill is shared with see its versions since then: the one that was current when the sharing began, and every
later one. The owner sees all of them. It is the same for a share with a person, a group or everyone, and for every way
to a version: the API, the skill-library MCP server and the download of its files. Search covers the newest version only.

`library_shares.since_version` holds the version that was current. `ILibraryAccess.OldestReadableVersionAsync` is the
one place that answers from it. New code that lists or returns anything but the newest version has to ask it.

- **A version number, not a time.** Versions are counted without gaps, so nothing has to be compared across clocks.
  `library_shares.created_at` could not serve: each save of the share list wrote every row anew, so it held the last
  change of the list. The list is now changed in place, and who stays on it keeps their start.
- **One save of the list, one version.** The skill's row is locked while the list is saved and its version read once.
  *Rejected: reading it for each row*: a version saved in between gave two people added together different starts.
- **Removing and adding again starts anew.** Taking someone off the list ends what they were given.
- **Several shares: the oldest counts**, for as long as it lasts.
- **A group is the subject, not its members.** Who joins later sees what the group sees. *Rejected: a start per member.*
  Memberships from the identity provider arrive at sign-in, so the start would depend on when somebody signed in.
- **Shares from before this rule begin with the version that is current at the update.** Their real start was not stored.
  *Rejected: showing them everything*, because too much cannot be taken back, while the owner can restore or send an
  older text at any time.
- **No stored start never means every version.** An older hub that still runs during an update writes such rows. The
  first time one is read, or the list is saved, it gets the version that is current then, and keeps it.
- **Restoring an older version makes it a new one**, which people it is shared with then see. That is the owner's decision.

A session that reports a local skill folder is still told which version it equals, also an older one. That needs the
complete text, so it tells nobody anything they do not hold, and without it a folder fetched earlier would be reported
as a conflict.
