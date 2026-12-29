# MCP servers of a project

A project can select MCP servers from its owner's library. Every session of the project gets them at its next
start, in addition to its own (#857).

## Decisions

**Read at every start, not copied into the session.** The alternative was to add the servers to a session's own
selection when it is created. A session that leaves the project would then keep them, one that enters would get
none, and a change in the project would reach nobody. The session's own selection is therefore never touched.

**Only library entries.** A project could also hold its own configuration, but that would be a second place for
values such as tokens, with its own encryption and its own access rules. The project stores the entry's id, and
its name so that an entry deleted later can still be named.

**The session's own server wins on the same name**, whether it comes from the library, the session's `.mcp.json`
or an API address. A session that brings its own `docs` asked for that one. Servers blocked for a shared session
stay blocked wherever they come from.

**A server that cannot be used is left out, visibly.** It may be deleted, no longer shared with the owner, have a
secret that cannot be read, or a configuration that cannot be parsed. A session's own server in that state refuses
the start. For a project the same rule would stop every session in it over something another person did. Leaving it
out silently would look like an agent that ignores its tools, so the session names it behind its ⚠ indicator and
the project settings mark it. It stays selected until the owner takes it out.

**A change applies at the next start.** Agents read their servers when they start. The project settings say so.
Taking a server out does not take it from a session that is already running: pause the session to do that.

## Who can see and change it

Only the project's owner. `/api/projects` reads and writes the caller's own projects, so for anybody else a project
does not exist (404), also when the project or a session in it is shared with them. A session shown to a recipient
is built from a fixed list of fields; neither the servers nor the list of missing ones is among them. No answer
contains a server's secret. Selecting a server needs access to it in the library. The owner's personal access tokens
read the ids and names in a project; they can list the same for the whole library already.

As with a session's own servers, whoever may write to a session can use the tools its agent has. The sharing
settings of the session can block servers for that case.

## Routines

A run of a routine is started by the cluster, not by the hub, and mounts a stored configuration. The hub rewrites
that configuration when the project's selection changes, when the routine moves and before the project is deleted.
It does so under the lock of the session and reads the project inside it, so with two replicas the newer selection
stays. If a routine cannot be written, the request answers 503 with `routine_mcp_pending` and can be repeated. A
project is deleted only after its routines have given up its servers, because afterwards nothing says any more which
ones were in it.

The configuration becomes empty and is never removed: a run whose secret is missing does not start.

Two limits:

- A routine created before this version on a hub with `AgentHub:SkillLibraryMcp` off has no place for the
  configuration if it had no MCP server. The session says so behind ⚠; creating it again helps. New routines always
  have the place.
- A change to the library entry itself, such as a new address or deleting it, reaches a routine when the project is
  saved with a changed selection or the routine moves. This is the same for a routine's own servers.

`tests/ProjectMcpServersProof` shows the way from the project to the tool the pinned Claude Code offers its model.
