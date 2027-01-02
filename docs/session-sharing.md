# Who can open a shared session, and where it shows up

A direct share gives one known user a role on one session; a link gives whoever holds it a role
on one session. This file records how those grants become access — for the session, for the
children its agent starts, and in the recipient's own session list — and the alternatives each
decision rejected. The HTTP and MCP surfaces that create the grants are in
`session-sharing-api.md`.

## One decision, many callers

Every surface that lets a non-owner in — the session page, terminal and file proxies, the
workspace diff, the token API, the MCP tools (#408) — asks `ISessionAccessService`, and the list
of sessions shared with someone is built by `ISessionSharingService` from the same rule. The
store (`SessionShareStore`) only *collects* the grants that could apply; which one wins is
`SessionAccessRules.Decide`, and nothing else decides it.

**The alternative was to let the store compute the effective role in SQL**, which is what the
single-session lookup did while there was only one possible grant per session. With inheritance
there are several, and the list query and the single lookup would each have had to repeat the
precedence in SQL. The first time one of them was changed without the other, a session would have
shown as Viewer in the list and opened as Collaborator, or the other way round. A test
(`StrongestGrantWins_WhereverItIsAttached`) checks that the two agree.

## Precedence

1. **Owner** beats everything. An owner never needs a grant and none can narrow theirs.
2. Otherwise **the strongest role among all grants that reach the session** applies:
   Collaborator over Viewer. A grant can only widen access, never narrow it.
3. Among equally strong grants, the most specific is reported as the reason (`inheritedFrom`,
   `sharedViaProject`, `sharedViaGroup`): a grant on the session itself before an inherited one, a
   share on an ancestor before a project share, a nearer session before a farther one, and a share
   for the person before one for a group they are in. This changes the label, never the level.

Grants that reach a session today:

| Scope | Source | Reaches |
|---|---|---|
| `Session` | direct share on the session | that session |
| `Session` | group share on the session, for an IdP or AgentHub group (#630) | that session, for every current member |
| `Session` | link on the session (token holder only) | that session, and nothing else |
| `Ancestor` | direct or group share on a session up the `parentSessionId` chain | every descendant |
| `Project` | share on a project, for a user or an IdP group (#409) | every session in the project, and their descendants |

**The alternative to "strongest wins" was "nearest wins"**: a child shared as Viewer under a parent
shared as Collaborator would open as Viewer. It was rejected because it makes a grant a deny. To
keep a collaborator out of one child, the owner would add a share that takes access away, and
revoking that share would silently give it back. With "strongest wins" every grant is additive,
and the only way to take access away is to remove a grant — which is what the share dialog
already shows.

## Sharing a whole project (#409)

The owner shares a project from its controls in the sidebar (⇪) with a user or a group, as Viewer
or Collaborator. The share opens every session in the project for that subject, including the
sessions started there later and the children of all of them. The dialog lists who has access,
and the session's own sharing dialog shows the project's shares beside its own, read-only.

It is one more scope, not a second mechanism: the store adds the project's grants for the
principal to the list it hands to `Decide`, and the precedence above applies unchanged. So **an
explicit share on one session can add to a project share, never reduce it**. Bob, Collaborator on
the project, stays Collaborator on a session shared with him as Viewer; Carol, Viewer on the
project, is Collaborator on the one session shared with her as Collaborator. The alternative, a
session share that overrides the project's role, was rejected for the reason "nearest wins" was:
it turns a share into a deny that silently lifts when it is revoked. Keeping someone out of one
session of a shared project means moving that session out of the project.

**Live, like the children.** Nothing is copied onto the sessions. Each access check looks up the
project of the session and of every ancestor in the same walk, so a new session opens on its
first request, a role change on the project reaches every session at once, and revoking the
share, moving a session to another project or deleting the project closes the session on the
next request. The alternative, writing a session share into every session of the project, has
all the faults of copying a parent's shares (see below), and it would also need a hook on every
way a session enters a project — creation, `session_create`, moving, the webhook trigger.

**Children inherit it through the ancestor rule.** A project grant found on an ancestor is
reported with `inheritedFrom` naming that ancestor, as a share on the ancestor would be. A child
started outside the project still opens; a child in the project is opened by the project share on
itself, which is the more specific reason. The list query does not follow a project grant into a
child of the same project, because that child is already listed in its own right.

**Within one owner.** A session's `project_id`, like its parent id, is whatever the creating
request named. A project grant therefore reaches only sessions whose owner owns the project, so
nobody can put a session into someone else's shared project and so show it to its recipients
(`OnlyTheOwnersSessionsInTheProject_AreReached`).

**Groups are the owner's own — for projects.** A project share names a group the owner belongs to.
Sessions were widened by #754 (below); projects keep the narrow rule until their dialog gets the
same search, because a project share reaches every session in the project and the wider rule was
asked for sessions only. Membership is read on every request, so somebody who leaves the group loses access at their next
sign-in; a share stays in place if the owner leaves the group, because it was the owner's
decision when it was made.

**Rows go with their project and their people.** `project_shares.project_id` references
`projects(id) ON DELETE CASCADE`, as the session tables do since #368: deleting a project removes
its shares in the same statement, and a project id that is ever reused starts with none. The
account purge removes the shares on the account's projects and the shares naming the account as
recipient.

The same walk feeds `IsSharedAsync`, so a session in a shared project counts as shared for the
sibling-file rule (`project-files.md`). Every caller that asks `ISessionAccessService` — web,
proxies, token API and the MCP tools (#413) — gets project access with no change of its own. The
token API and the MCP tools cannot manage project shares yet; only the web app can.

## Sharing one session with a group (#630)

The share dialog's recipient field offers groups (which ones: next section) next to people, each labelled
with its source ("ops · AgentHub", "ops · identity provider"). A pick names exactly one group key
(`docs/enterprise-groups.md`), so a share made for the AgentHub group never reaches members of an
identity-provider group of the same name, nor the reverse. Typed text without a pick is always a
username: a person called `release` and a group called `release` cannot be confused by the Add
button.

**A table of its own, `session_group_shares`.** The alternative was a subject column on
`session_shares`, as `project_shares` has. It was rejected because everything that touches
`session_shares` treats `recipient_owner` as a person: the owner handover renames it, the account
purge deletes by it, the token API and the MCP tools list it as users. A group key in that column
would be renamed by a handover of someone who happens to share the group's name, or listed to an
API client as a person. The separate table keeps those paths unchanged, and its foreign key
removes the rows with their session.

**Membership is read on every request**, through `group_memberships`, exactly like a project's
group share: a member removed from an AgentHub group loses the session on their next request; an
identity-provider group closes at the next group refresh, and once the last refresh is older than
`MaxStaleMinutes` the IdP groups are dropped, so the session closes too (fail closed). Deleting an
AgentHub group revokes its session shares along with its other grants (`RevokeGrantsAsync`), so a
group created again under the same name starts with nothing. Copying the share onto each member
at the time of sharing was rejected: it would keep access for someone who left the group and miss
everyone who joined later.

The owner can always remove a group share, even after leaving the group, because removing never
widens access.

## Which groups a session can be shared with (#754)

Until #754 only the owner's own groups. Owners asked to share with a team they do not belong to
(another department reviewing a session), which meant asking an admin to add them to that group
first — a membership that then also carried that group's role, limit and every share made with
it. Enterprise only, like everything about groups.

| Who | `Ee:Groups:ShareVisibility: all` (default) | `member` |
|---|---|---|
| admin | every group | every group |
| everybody else | every group | their own groups |

"Every group" means every AgentHub group and every identity-provider group that at least one user
was in at their last group sync. A name that is only mapped to a role is not a group, because
nobody is in it; neither is an identity-provider group nobody has signed in with yet, because the
hub has never heard of it.

**Names, nothing else.** The search (`GET /api/ee/sessions/{id}/shares/groups?query=`) answers only
the session's owner, so only someone who may share learns group names, and it returns group keys:
no member count, no members. The owner's own groups come first, at most 20 per answer, filtered
on the name without its `agenthub:` prefix. It has a rate limit of its own (120 a minute per
user): the dialog asks on every pause in typing, and the people lookup's 30 would run out within
one search, while group names are not a directory of people. Admins see members in the admin area
as before.

**A share gives the group's members exactly the chosen role** (Viewer or Collaborator) on that
session and its descendants, and nothing else: it confers no membership, so the owner gains
nothing on the group's side, and members get no role, limit or other grant the group has. The
strongest grant still wins for someone who has several, as everywhere in this file.

**The group must exist when it is named.** Outside the owner's own groups the backend checks that
the group was created here or has a member reported by the provider; otherwise "No such group".
Accepting any name was rejected: a typo would become a grant that waits until a group of that name
appears — possibly a different team — and then opens the session to it.

**Why `all` is the default.** The issue asked for it, and group names are rarely secret inside one
organisation. Where they are (names that reveal a reorganisation, a customer, an incident), the
admin sets `member` (Helm `ee.groups.shareVisibility`) and gets the pre-#754 behaviour; admins keep
seeing every group either way, because they see them in the admin area already. A per-group
"hidden" flag was considered and left out: it needs an admin to anticipate every sensitive name,
and identity-provider groups appear without anyone in the hub creating them. A misspelt value stops
the backend (and fails `helm template`): falling back to `all` would widen what users see without
anybody choosing it, falling back to `member` would quietly undo what the admin chose.

**Rejected: anyone may name any string.** That is "any group the IdP reported for anybody" without
the existence check — the reason #630 started with own groups only. With the search the names are
visible anyway; what remains guarded is that a grant names a real group.

A side effect to know about: everyone in a large group sees a session shared with it under
"Shared with me" and gets the #601 alert. An owner who shares a session with a group of hundreds
does that to all of them; the owner can remove the share, which takes the session away again.

**"Shared with me" and alerts need nothing new.** The listing query seeds group grants next to
direct ones, so a group share appears live, with `sharedViaGroup` naming the group, and the
desktop alert of #601 fires once for the session like any other share. A group share counts for
`IsSharedAsync` whether or not the group has members right now, as a project share does.

The token API and the MCP tools cannot manage group shares yet; only the web app can. Everyone they
let in is still checked by the same `ISessionAccessService`, and the MCP policy applies to group
members as to every other participant.

## Children inherit live, not by copy (#410)

A session started by a shared session (`session_create` with `parentSessionId`) is opened by the
same people with the same role. The store walks the chain on every request: for one session it
collects the principal's shares on the session and its ancestors, and for the list it descends
from every session shared with the principal to all its descendants.

**The alternative was to copy the parent's shares onto the child when it is created.** It was
rejected because a copy outlives the decision it copied. Revoking the parent's share would leave
every child shared, a role change on the parent would not reach its children, and a share added
after the children started would not reach them at all. Deleting the parent would leave the
copies behind on the children as grants nobody remembers making. Live inheritance stores
nothing: removing the parent's share closes the children on the next request, and deleting the
parent (its shares go with it, `ON DELETE CASCADE`) closes them too, with no grant left over. The
owner keeps the children.

The cost is a recursive query per access check. It is bounded by `SessionDescent.MaxHops` (64),
the same limit every other chain walk uses, which also ends a corrupt cycle, and it follows the
`sessions` primary key upwards and `idx_sessions_parent (owner, parent_session_id)` downwards.

### The chain stays within one owner

A `parentSessionId` is whatever the creating request named. If the walk followed it across
owners, anybody could hang a session of their own under someone else's shared session and so show
it to that session's recipients. The walk therefore only steps to a parent or child with the same
owner; a session of another owner under a shared one inherits nothing
(`SessionOfAnotherOwner_UnderASharedOne_InheritsNothing`).

### What else follows the chain

- **The MCP sharing policy.** The policy a pod is held to is its own blocks plus those of every
  ancestor. Otherwise a collaborator could ask the parent's agent to start a child and use there
  the servers the owner blocked on the parent. The sharing dialog still shows and edits the
  session's own policy.
- **The sibling-file rule** (`project-files.md`): a session that somebody else can open reads no
  sibling project files. A direct share on an ancestor opens the child, so the child counts as
  shared.

## Enforcing the MCP policy when the backend cannot answer

The policy is read live on every MCP call (`/internal/sessions/{id}/mcp-policy`), because the
owner can add or lift blocks while the pod runs and the dialog promises the change applies on the
next call. The answer carries two fields: `decision` settles the call, and `restricted` says
whether the session blocks anything at all. The Claude hook denies on `decision: "deny"` alone;
`restricted` is only remembered in the pod's private `TMPDIR`.

What a call gets when the endpoint cannot be reached is the real choice. Handing it to the
ordinary approval, as for an unrestricted session, would let a participant allow exactly the tool
the owner blocked, and auto-approve would allow it with nobody asked. So the hook denies every
MCP call during an outage if the session is known to be restricted — from `AGENTHUB_MCP_POLICY`,
which the backend sets when it builds the pod, or from the last answer the hook saw. The
environment is the floor: the agent can rewrite the state file but not its own pod's
environment. A backend that cannot read the policy while building the pod sets the flag, since
an unknown policy is treated like a restricted one.

The limit of this: the hook runs as the agent's own uid, so the remembered state is a file the
agent can delete. There is no place in the pod it cannot write to — the session agent's memory
is reachable over loopback with a token from the same environment. An agent that removes the file
during an outage drops back to the environment flag, so a restriction added after the pod
started is then not enforced until the backend answers again. With the backend reachable the
live answer decides every call, and nothing in the pod changes that.

A tool request that ends without a decision reads the policy once more. MCP tools and resources need
that answer; without it the request is denied with a text that asks to try again. Other tools go to
the CLI's own dialog.

Rejected: denying every MCP call as soon as the endpoint is unreachable. It would take user MCP
servers away from unrestricted sessions for every backend blip, for no protection they asked for.
Also rejected: the environment variable alone. It goes stale the moment the owner adds a block to
a running session, which is the usual order (start, then share, then restrict).

### Approvals

Viewers, including read-only links, see a status while the owner has a pending tool request.
After access checks the hub looks up all running Viewer sessions together and returns only
`approvalPending` when true. The owner's card and the hint both depend on an undecided row.
Rules and automatic approvals bypass insertion. If a hook disappears without expiring its
request, both can remain until the five-minute sweep expires requests older than 35 minutes.

The insert uses the request's launch ID when supplied and otherwise reads the session's current
launch in the same statement, so a late request naming an earlier launch cannot explain a later wait.
A trigger would hide this rule from readers of the store, and session creation time does
not change on resume. The hint is omitted without a matching ID, including old rows and
writes by an older hub. Handover updates the owner in place. Copying a session does not
copy its requests.

The hint is not for routines. A manual job can overlap the recorded run and the approval
requests do not identify their run.

Approvals apply the session's MCP sharing policy as well. The backend reads it when the agent asks,
when a person decides (web app, chat, or switching auto-approve on) and when the agent reads the
decision, because the owner can change it at any time in between. A block comes before auto-approve,
the self-service built-ins and an earlier "allow always". An "allow" for a blocked tool is stored
and shown as "deny" and adds no "allow always" rule. When the policy cannot be read, the approval gets
no answer instead of an "allow". Tools that reach no MCP server skip the read.

Rejected: checking at the surfaces where people decide. There are five of them, and each new one would
have to remember it.

### MCP resource tools

Claude Code reads MCP resources through built-in tools (`ListMcpResourcesTool`,
`ReadMcpResourceTool`, `ReadMcpResourceDirTool`) that carry no `mcp__server__tool` name. They go to
the same policy hook, which passes the `server` argument along, and the backend decides them as
a server-level block (`McpPolicyMatcher.IsResourceTool`, `IsBlocked(agent, tool, server, policy)`).
A call without a server lists every server's resources, so it is denied whenever any server is
blocked. Approval requests name the server the same way (`server`); a runtime image that does not send
it yet has these tools denied in a session that blocks a server, until the session restarts on a newer image. Tool-level blocks do not reach resources: a resource is not a tool, and the dialog asks
for tool names. Rejected: letting the listing run and filtering its result per server. The
blocked server would be contacted all the same, and the filter would act after the fact.

## Links stay link-only

A link opens exactly the session it was made for, for whoever holds the token, and nothing else:
not the children (the token names one session, and a child started later was never part of what
was handed out), and not anybody's list (a link has no recipient to list it for). An ancestor's
link does not make a child "shared" for the sibling-file rule either.

## Where a shared session shows up (#407)

`GET /api/sessions/shared` returns every session a direct share or a project share opens for the
caller, including inherited children, in the sanitised shape of `SharedSessionInfo` with
`accessRole`, `sharedBy`, `inheritedFrom`, `sharedViaProject` (the project's name, shown as
"via project …") and — only when the caller can open the parent too — `parentSessionId`. The web
app merges it into the owner's list on every poll (every five seconds), so a new share appears
without a reload and a revoked one disappears on the next poll. In the sidebar and on the
Sessions page shared sessions form the group "Shared with me", children nested under their
parent and marked "child of …"; owner actions (pause, edit, share, delete, reorder) are not
offered.

A child whose parent the caller cannot open (it was shared directly, the parent was not) names no
parent, so the list never leaks the id of a session the caller cannot see.

### The recipient's view uses the session's own transport (#495)

`SharedSessionInfo.uiMode` is the session's stored `ui_mode`, on every path: listing, named,
inherited, project and link. The web app picks the transport from it, the same way it does for the
owner. A legacy `chat` session reads chat frames only. A recipient view that defaulted to
`terminal` drew the terminal composer, and its keystrokes went into the piped CLI's socket, which
ignores them. The Collaborator's message was accepted and never reached the agent. Releases
before 1.21.0 behaved this way, because the share store's session columns had no `ui_mode`.
`SharedChatModePostgresTests` pins each path.

Rejected: having the chat-mode pod also accept terminal `input` frames and turn them into turns.
Keystrokes are not messages. A paste, an Enter or an arrow key has no turn boundary to map to.
The fix would also have hidden a projection that was wrong about the session in other ways too.
The role still decides who may send: a Viewer gets the chat stream read-only, and the proxy does
not forward a Viewer's frames at all.

### Counters, filters and alerts

The status filters treat a shared session like any other: "Question open" and "Your turn" find it
whatever the role, because the row shows that status. The "your turn" count and the question alert
count it only for a collaborator: a viewer cannot answer, and a counter that a person can never
bring down by doing something is noise. A viewer is still alerted when the session finishes or
fails.

## Shared sessions on the home screen

Home lists all directly shared, inherited and project-shared sessions in a separate “Shared
with me” section with owner, role and status. Mixing them into the six-session owned preview
was rejected because recent owned sessions could hide every share. The existing access-role
rule still controls “Needs you”: collaborators can answer, viewers can see an open question
without increasing the waiting counter. The list follows the normal session refresh, including
revocations; it does not cache grants independently.

## The history a shared reader gets (#427)

Everyone a session is shared with — a named share, an inherited child, a project share, a link;
Viewer and Collaborator alike — reads the same conversation the owner reads, through one service,
`ISharedSessionHistory`. The web app's `/api/sessions/{id}/conversation` for a non-owner, the
link's `/api/shared/{token}/conversation`, the token API's shared branch and the MCP read tools of
#425/#426 all call it with the `SessionAccessResult` they resolved for that request; the service
never resolves again, so a revoked share or an expired link is refused by the same call that
refuses everything else, on the next request.

**Where the history comes from.** A running session is read live from its pod, as the owner's
Workspace is (`LiveTranscriptReader`); a stopped one from the stored copy. Before #427 the link and
token paths read only the stored copy, to spare a Kubernetes read per poll. That copy is two
pieces: the whole file in S3, written through a presigned url that expires after twelve hours,
and the last `ScrollbackLimits.MaxChars` (1,000,000 characters) in Postgres. Once the url had
expired, a long session's shared history was that Postgres tail — a few hours — while the owner
saw everything. The pod is now asked only when the *stored* status is Running, so a stopped
session still costs no Kubernetes read.

**Bounded pages.** At most 500 entries and about 1,000,000 characters per page (fewer entries,
`truncated: true`, `nextOffset` where it stopped; one oversized entry is still returned alone so
the cursor always moves), and at most 100,000 characters of scrollback. `offset: -1` keeps the
newest entries of the window; any other offset keeps the oldest, so following `nextOffset` has no
gaps. The owner's own page keeps its larger bound — the owner can download the whole state anyway.

**Sanitized like the shared status.** Session secrets are already masked by the pod before any
transcript leaves it (`secret-mask.js`, `session-secrets.md`). What the pod does not mask, because
they are not secrets in that sense, are the session's callback token and the inline MCP
configuration — which `SharedSessionInfo` withholds (`mcpConfigJson: null`). An agent that prints
its environment or its MCP config would otherwise hand a link holder the token that acts *as the
session* (`agent_send`, `secret_request`) and the owner's MCP credentials. Both are replaced with
`[redacted]` in entry text, tool lines, scrollback and the link's plain-text transcript. Header,
`env` and `url` values of the MCP config are withheld whole; server names, commands and arguments
stay readable. Values shorter than eight characters are left alone, for the reason `SecretMask`
gives.

**Rejected: a separate, pre-sanitized "shared transcript" written at upload time.** It would have
doubled the stored history and, worse, gone stale the moment the owner changed the MCP config or
a share was created after the upload. Sanitizing on read costs a string replace per page.

**Not covered:** credentials of library MCP servers (resolved at pod start, not on the record)
and the provider login the CLI keeps in its own files. The pod omits sign-in screens from uploads
(`sign-in-privacy.js`), but an agent that prints its own credential file shows it to every reader
of the history, the owner included; withholding those would need the hub to read the
credential secret on every page, which is the per-poll Kubernetes read this design avoids for
stopped sessions.

## Choosing a recipient (#470)

Which email addresses find a person: [confirmed-addresses.md](confirmed-addresses.md).

Both share dialogs — the session's and the project's — take the recipient from one combobox
(`RecipientPicker.vue`). Picking a suggestion, by click or with the arrow keys and Enter, *selects*
that account: the input shows the person with a tick, a status line names the username, and the
list closes. Nothing is shared until Add (or a second Enter), with the role chosen next to the
field. Escape closes the list and leaves the dialog open.

The alternative was click-to-add: a suggestion shares at once with the role currently set, the
way the library's user multi-select adds a chip. It was rejected for the share dialogs because
sharing grants access to a live terminal and its secrets — a stray click on the wrong row of a
list that changes under the pointer as results arrive would hand that out, and the role select
sits to the right of the field, so a click-to-add flow invites sharing before the role has been
looked at. Select-then-Add keeps one deliberate step, and the same button serves a typed exact
username or email, which is still needed where the administrator turned suggestions off. The
library picker stays click-to-add: adding a reader there is a draft until its form is saved.

The bug this replaced: choosing a suggestion wrote its username into the input, and that input
is also what starts a lookup. If the typed text already was the username, nothing changed; if
not, a new lookup showed the same suggestion again. Either way the click had no visible effect.
The picker therefore keeps the typed text (`query`, the only thing that starts a lookup) apart
from the selection, which Add prefers over the text. Typing again drops the selection.

The list is an ARIA `listbox` of `option`s owned by an input with `role="combobox"`, with
`aria-activedescendant` following the highlighted row, so focus never leaves the input and a
screen reader announces the row the arrow keys reach. Options cancel `mousedown`, otherwise the
input's blur would close the list before the click landed.

## Private chat copies for direct Collaborators (#949)

A direct Collaborator gets questions, decisions, results and failures of the session in their own chats: the
private Telegram chat linked to the account, the bot's direct message in Slack and their verified Signal number.
With several, they get the messages in each.
Existing and new direct shares start on. One switch, **Send me messages**, turns all chats off for one session
without changing its owner's notifications. Rejected: a switch for each chat. Somebody who wants quiet would have
to find each one.

Who switched a chat off for their own sessions gets nothing there. The access rule is the one of the terminal:
current write access. A Viewer or a link never qualifies. Access through a group, a project or a parent session
sends nothing by itself, see [below](#messages-for-access-through-a-group-a-project-or-a-parent-session-949).

Slack copies go only to the direct message, never to the channel a person chose for their own sessions and never
to the fallback channel. Others can read those, and the owner shared the session with one person. Slack knows a
person by the email address alone, so that address has to be confirmed; [confirmed
addresses](confirmed-addresses.md#copies-of-shared-sessions) has the rule. Home says in which chats messages
arrive and why not in the others. Without that line a missing message would look like an error.

The first message in each chat explains the share and offers a way to turn messages off.
Copies name the owner. Results and failures are informational. A decision can
be answered by a button or a reply to that exact copy, in Slack in its thread, in Signal by quoting it. A command approval
only identifies who must act. A message sent before removal stays in the chat,
but its buttons and replies stop working. Sharing again creates a fresh grant.

An update sends nothing about what happened before it: copies start with the next event.

Keep the owner's chat binding separate. Reusing it for recipients would let an
unrelated message or a pinned chat select somebody else's session. A receipt
identifies one delivery under one grant. Check the current grant, session owner,
account link, preference and effective access again before sending, editing or
accepting input. If the check fails, stop. A stored receipt alone grants nothing.
Use the same conditional decision update as the web app, since two replicas
cannot coordinate through an in-memory lock.

## Messages for access through a group, a project or a parent session (#949)

One such grant can cover many people and many sessions, and nobody picked this person for this session. So messages
are off until the person switches them on, for one session or for a whole project. Only the person can do it.
The owner sees neither the choice nor a list of who gets messages.

**The choice is a wish, not a right.** `session_message_choices` and `project_message_choices` only say what somebody
wants. The grants are read again for each message, edit and answer, as for a direct share. Rejected: a stored list of
recipients. It would go on after the access is gone.

**What a project sends.** Questions, decisions and failures. Results come only from sessions switched on one by one,
and approvals too, which only the owner can answer. With every result, a project with many sessions would bury the questions.

**Which choice counts.** The one for the session, then the direct share, then the project. So a single session of a
switched-on project can send everything or nothing. `SharedChatStore.Subscriptions` is the only place with this order.

**Sessions started from a shared one** are not included. Each can be switched on by itself. An agent can start many of
them, and the person chose one session.

**When access ends**, the next check deletes the choice. Coming back does not revive it, and the old buttons stay dead.
Three cases are no such end:

- An error or a database that does not answer deletes nothing.
- A session that leaves the project, or that the person cannot open, does not end the choice for the project.
- When the identity provider does not answer for too long, the hub drops the person's groups. Nothing is sent then.
  `user_groups_expired` remembers why they are gone, so the choice is kept until the provider answers again.

A choice against messages is never deleted. It can do no harm and is still what the person wants.

**In the chat** the off button ends the messages of that one session. The first message says so and links to the page
where the project is switched. Rejected: a second button for the project. One wrong press would silence all its sessions.

**Beside a hub of the version before.** That hub knows direct shares only and sends only to them, once. The switch of a
direct share is therefore still written to `session_shares.send_messages` as well, and off there is off here. An update
switches nothing on. Somebody who switched a session off at the new hub and on again at the old one stays off.

`tests/SharedChatProof/choices.mjs` shows all of this with two hubs, and with the version before beside them.

## Choosing server blocks in Share (#934)

The sharing form leads with the recipient and role. Terminal access has consequences
for the whole session, so its warning stays visible even when the lookup help is closed.

The saved policy is authoritative. Configured names from inline settings, selected
library ids and the project are suggestions, alongside the built-ins. The startup
filter matches the configured name before runtime name translation. The choice
applies to the session, regardless of who submitted a turn. A built-in may be
unavailable in a particular image or disabled by the administrator.

Listing only known servers would silently withdraw rules when a server was
removed or a lookup failed. Saved names therefore remain individual rows until
explicitly unchecked. A separate input covers future names. Unlike a text-only
editor, the checkboxes keep saved names intact even when they contain a comma.

Refreshing the shares and saving the policy both replay local additions and
removals onto the latest server and tool lists. If the read before Save fails,
nothing is sent. A change made between that read and the write can still be
overwritten. A versioned conditional write would close that gap but needs an
API change beyond the dialog.
