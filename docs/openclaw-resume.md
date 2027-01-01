# Reopening an OpenClaw terminal

The terminal opens the most recently used chat whose history is available. The native
index maps a key such as `agent:main:main` to a transcript ID. A new chat or
a reset can change the mapping. Each start reads the index again, including
an in-place restart after changing accounts. Workspace displays the terminal
the CLI restores. OpenClaw has no separate Workspace transcript reader.

The first release with this runtime (v0.5.0) already passed the hub session
ID on resume. The CLI has been pinned to 2026.7.1-2 since its introduction.
It creates a chat when given an unknown key. Using the hub ID can therefore
open a second chat. Always selecting the default would instead leave behind
work in the second chat. Prefer the latest interaction over index maintenance
time and keep both histories. OpenClaw accepts a whole chat name after /session, including spaces, colons
and non-ASCII characters. Pass its full key in one argument. Only the internal
chat kinds are excluded. A session paused before its first chat can still open
an empty terminal. If a chat index is unreadable or none of its transcripts
is available, stop with an explanation.
