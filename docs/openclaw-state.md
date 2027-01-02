# What is saved of OpenClaw

Since 2026.11 OpenClaw keeps conversations in a database, `agents/<id>/agent/openclaw-agent.sqlite`, and the sign-ins in others beside it
([openclaw-sign-in.md](openclaw-sign-in.md)). `openclaw/state.js` prepares what the session agent saves ([state-archive.md](state-archive.md)). Measured with 2026.12.21.

- **A list of what goes in**, and not of what stays out as for the other agents: the configuration, the workspaces, skills, plugins, and of every agent its
  database and its old session files. A name on neither list is not saved, and the session agent's log names it. So a later version cannot put a
  sign-in into the saved state unnoticed, and we see when it keeps something else in a new place.
- **The database is copied with `VACUUM INTO`** while OpenClaw works. The copy is consistent and has no free pages, so nothing deleted is left in it. 490 MB took
  0.4 seconds on one CPU, and packing it 3.3 seconds. It also has two tables for sign-ins of a single agent. They were always empty. If not, they are emptied in the copy, which is then copied once more.
- **If the copy fails, nothing is uploaded.** The save before stays. The terminal says why, for example that `/tmp` has not enough space (twice the size of the
  database is needed), and the page shows "State not saved" and asks before a pause, until a save works again.
- **A container that ends without a word** starts again in the same pod, and its database is newer than the saved one. It steps aside while the saved state is
  unpacked, and comes back if it can be read. If not, the session goes on from the save, says so, and keeps the damaged file in the pod as
  `openclaw-agent.sqlite.unreadable`, the last one only.

## Rejected

- **Saving the file as it is**: a turn that is being written lies in `openclaw-agent.sqlite-wal`. A copy of both files at slightly different moments can be unreadable.
- **The backup function of SQLite**: it copies free pages too, and with them a sign-in that was deleted.
- **Searching the archive for the sign-in before every upload**: a person can have pasted a key into the conversation, and then nothing would be saved any more. The
  proof does search it.
- **Saving the other databases without the sign-ins**: these are in the same table as settings, and `client/` refers to the exact file.
