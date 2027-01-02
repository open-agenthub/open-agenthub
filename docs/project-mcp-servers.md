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
Taking a server out does not take it from a session that is already running; it has it until it restarts. To cut off
access at once, change the credential at the provider. The settings say this where a server is taken away.

**A save sends only what was changed, with the version it was made from.** Sending the whole selection
would let a window opened earlier bring back what another one has withdrawn since. An outdated selection is refused (409 `project_changed`), the dialog takes over the stored one with
the person's own changes on top, marks the rows changed elsewhere, and saves only when asked again. Secrets and MCP
servers have a version each: changing one part is no reason to refuse the other. The web app always
sends the version. An API client that sends none is not checked, so that clients written before it keep working.

## Child sessions

A session started by another one in the same project follows the project like its parent. In every other case it gets
only those of its project's servers that its parent had when it started it. The alternative, giving it all of the
other project's servers, would make the choice of a project by an agent a choice of tools. The limit is a list of library ids stored with the session: it
holds when the session is resumed or copied within the project, and passes on to sessions it starts itself. Servers the
sharing settings block for the parent are left out of the list, and out of what the child takes over from its parent.

An agent that names library servers for the child can name only those its own session has; any other id is refused with
`mcp_server_not_allowed`. One the parent has only through its project comes to the child through
the child's project, and is refused if that does not select it: as the child's own it would outlast the project's
selection. Leaving a server out instead would start a child that lacks a tool with nothing saying why. A server
of the parent's own that its sharing settings block is dropped from the child's selection rather than refused. The
owner's own requests in the web app and the API are not held to this.

Only the owner ends the limit, by moving the session to another project. A project's servers that are left out this
way are named behind ⚠.

## Deleting a project

Deleting marks the project first. From then on nothing can enter it (409) and it gives no servers. Its routines give up
its servers next, and only then it goes, because afterwards nothing says any more which ones were in it. Storing a
session reads the mark in the same statement and holds the project's row until it is done: a check beforehand would leave
a gap in which another replica deletes the project and the routine keeps its servers for good.

If a step fails, the project stays marked. The sidebar shows that, with "Finish deleting" and "Keep project". Taking
the mark away automatically was the alternative, but by then some routines have already lost the servers.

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
that configuration when the project's selection changes, when the routine moves, before the project is deleted, and
when a library entry it uses is changed, deleted or shared with fewer people. The last applies to the routine's own
servers too, and to routines of every owner.
It does so under the lock of the session and reads the project inside it, so with two replicas the newer selection
stays. If a routine cannot be written, the request answers 503 with `routine_mcp_pending` and can be repeated. The
hub also keeps trying by itself: a deleted library entry cannot be deleted again to finish the work. Every 30 minutes it
writes all routines that select a server, for access that ends without a change to an entry, such as a group somebody left. This also renews the access
tokens of API servers, which are valid for 12 hours.

What a routine still has to be told is marked on the routine, in the transaction that changes the selection, and the mark
goes only after its configuration is written. Looking for routines that select a server is not enough: one that missed
the removal of its last server selects nothing any more, and only its stored configuration still names it.

Saving a library edit waits only for routines selecting that server directly or through a project.
Including every pending repair in a save made each unrelated locked routine add about 2.7 seconds
and appear in the failure count. Deletions and sharing changes still check every marked routine.
Deferring them to the regular pass could leave a removed server in a routine's mounted configuration
until the next successful repair. The mark records a change, not the IDs in the previous configuration.

An own server a routine cannot use is left out and named behind ⚠, where any other session refuses to start: nobody is
there to read the refusal, and the stored configuration would stay as it was, with the server that was taken away.

The configuration becomes empty and is never removed: a run whose secret is missing does not start.

One limit:

- A routine created before this version on a hub with `AgentHub:SkillLibraryMcp` off has no place for the
  configuration if it had no MCP server. The session says so behind ⚠; creating it again helps. New routines always
  have the place.

`tests/ProjectMcpServersProof` shows the way from the project to the tool the pinned Claude Code offers its model,
and two hub processes that move a routine into a project and delete that project at the same time.
