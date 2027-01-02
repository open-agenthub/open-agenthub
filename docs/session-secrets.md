# Named secrets for sessions: where they live, how they reach a pod, what keeps them out of view

Handing an agent a secret used to mean pasting it into the prompt or the chat, where it stays in
the transcript, the scrollback and every chat relay that posted the turn. The credential store only
knew fixed kinds (provider logins, API keys, git tokens, the SSH key). This file records how a
generic store for named secrets was added, and the alternatives each decision rejected.

## Storage: one Kubernetes secret per user, never mounted

A user's secrets live in `usersecrets-<owner>`: metadata (id, name, delivery, description, last
change) as one JSON document under `index`, and every value under a key of its own,
`value.<id>`, as raw bytes. `GET /api/secrets` answers with the metadata; nothing answers with a
value, and the response type has no field one could end up in.

- *Rejected: the values inside the JSON document*, as `GitPatStore` keeps its tokens. JSON escaping
  can grow a value with control characters to six times its size, and the 1 MiB a Kubernetes
  secret may hold would then be reached long before the limits below say it should be.
- *Rejected: the existing `creds-<owner>` secret.* It is projected into every pod (key by key, so
  safely today), and it already holds the SSH key and every PAT; a full secret store would have
  shared the 1 MiB with them.
- **Limits:** 32 secrets, 16 KiB each, a name of at most 64 characters. A full store is about half
  of what a Kubernetes secret may hold, so it can always still be written. 16 KiB fits a
  service-account key or a kubeconfig; anything bigger belongs in the workspace.
- **Writes are optimistic.** The store is read, changed and replaced with the `resourceVersion` it
  was read at, and retried with jitter on a conflict. A plain replace let the later of two writes
  drop the other's secret; the secret request flow writes here while the owner may be editing the
  same store in another tab. Against a real API server, eight concurrent writers exhausted five
  immediate retries, which is why there are sixteen, jittered.
- The secret carries the owner label, so the account purge removes it with the others.

## Names, and which ones are reserved

A secret is delivered either as an **environment variable** (`env`) or as a **file** in
`~/.secrets` (`file`); its name is the variable's or the file's name. A third delivery,
`browser`, never reaches the pod: the hub types the value into the session's browser, on the websites
its owner allows ([design/browser-secrets.md](design/browser-secrets.md)). The id identifies a secret,
not the name: `POST /api/secrets` without an `id` stores a new one, with an `id` it changes that
one — name, delivery, description, and the value if one is sent. The id survives every change,
rename included, so project and session selections keep pointing at it.

### Duplicate names, and where they are refused (#253)

Until #253 names were unique per user (case-insensitively), and saving under a stored name updated
that secret. That made a production and a staging `API_KEY` impossible to keep side by side, though
no session should ever get both. Names may now repeat. What must not repeat is **where a secret
lands in one session**: two secrets with the same delivery and the same name would be one key of
the session's copy, and the later one would silently win. The comparison is exact (`API_KEY` and
`api_key` are two variables and two files), and a variable and a file of one name do not collide.

`SessionSecretConflicts` refuses a set with such a pair wherever a session's set is decided, with
a 400 (an `invalid_argument` over MCP) that names the place and the ids:

| Where | Checked |
|---|---|
| creating a session (web, API, token, MCP spawn) | its selection, grants and inherited grants together |
| editing a session | the same, when secrets, grants or the project change |
| a project's selection (create, edit) | the selection itself — every later session would get both — and every session in it |
| saving a secret (rename, change of delivery) | every project and every session, inside the store write, so nothing is stored |
| answering a secret request | the session with the new grant |

The dialogs show the clash before saving and disable the button; the hub's check is what holds.
Delivery itself withholds both sides of a pair, should two concurrent edits ever produce one, and
logs the session id: an agent finding a variable missing is better than one working with a value the
owner did not mean.

- *Rejected: keep names unique and let the owner pick another name.* The name is what the tool
  reads (`KUBECONFIG`-style conventions); `API_KEY_STAGING` would need a wrapper in every session.
- *Rejected: let a grant override the selection on a clash.* Which one wins is exactly what the
  owner did not say; a refusal asks them.
- A request for a name with two stored namesakes opens a new form instead of one of them; the form
  lists the namesakes.

- Variables: `[A-Za-z_][A-Za-z0-9_]*`.
- Files: `[A-Za-z0-9_][A-Za-z0-9._-]*` — no leading dot, so neither `.`, `..` nor the kubelet's own
  `..data` link can be named, and no slash, so a file cannot leave the directory.

**Reserved variables** (`SessionSecretStore.ReservedEnvNames` and `ReservedEnvPrefixes`) are
refused at the edge:

| Reserved | Why |
|---|---|
| `AGENTHUB_*` | everything the runtime itself sets: callback token, presigned upload urls, mode, policy |
| `HOME`, `PATH`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `PWD`, `OLDPWD`, `HOSTNAME`, `SHLVL`, `TMPDIR`, `TMP`, `TEMP`, `LANG`, `LANGUAGE`, `TZ`, `LC_*`, `XDG_*` | the process environment the runtime and the CLIs rely on; `TMPDIR` points at a directory the agent owns on purpose (CLAUDE.md) |
| `LD_*`, `DYLD_*`, `NODE_*`, `BUN_*`, `NPM_CONFIG_*`, `GIT_*`, `SSH_*`, `IFS`, `ENV`, `BASH_ENV`, `CDPATH`, `PROMPT_COMMAND`, `PS1`–`PS4` | they change which code a process loads. The session agent (PID 1, holding the callback token) and the approval hooks are such processes, and the hooks are what an interactive session's tool approvals rest on |
| `ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_*`, `CODEX_*`, `CURSOR_*`, `OPENCODE_*`, `OPENCLAW_*` | the runtime sets the API keys among them; the rest configure the CLIs, and a variable such as `ANTHROPIC_BASE_URL` redirects where the CLI sends the login it was given. A secret request is exactly where an agent could ask for one |
| `OTEL_*`, `KUBERNETES_*` | telemetry the runtime configures; service discovery variables |

A test builds the pod spec for every agent and authentication mode and fails if any variable in it
is not reserved, so a variable added to the pod later cannot be overridden just because nobody
remembered this list.

**A name can become reserved after somebody used it.** Only a new name is refused: saving a new
secret, or renaming one to such a name. What is stored keeps its place in the list, in a handover and in
masking, and can be renamed, changed or removed. No session receives it as a variable any more; the
list says so, and that a new name or delivery as a file helps. A running container keeps the value it
was started with until its next start, and it stays masked there. A schedule's copy loses it the next time
its owner's secrets are brought up to date. While hubs of two versions run during an update, the older one can
still write it into a copy; the next change or start after the update settles that. The agent sees the
same notice in `secrets_list`, and its request for that name asks the owner instead of being answered
with it. *Rejected: checking the stored names with the same rule.*
The entry would vanish from the list and could not be removed, and the next change of any other secret
would leave its value behind without a name.

The price of reserving whole provider prefixes: a tool that wants its own
`OPENAI_API_KEY` gets the secret under another name or as a file.

## Selection: projects select, sessions narrow

A project holds `secretIds`; a session holds `secretIds` too.

| Session's `secretIds` | In a project | Outside a project |
|---|---|---|
| `null` (omitted) | the project's selection, live | nothing |
| `["id", …]` | these, as far as the project still selects them | exactly these |
| `["*"]` | spelling of `null`, so a PATCH can go back to following the project | |

- **The default is nothing.** For git PATs `null` means "the default PAT of every host", because a PAT is only
  ever offered to the host it belongs to. A secret is handed to the agent outright, so
  "everything, including what is stored later" is not a default anyone should get unasked.
- **An explicit list must lie within the project.** It is refused (400), not cut down: a caller
  that asked for a secret and silently got a session without it finds out only when the agent fails
  on the missing variable. A project narrowed *later* does take the secret away from its sessions,
  running ones included — a selection can lose entries that way, never gain them.
- *Rejected: the project as an allow list only*, with every session choosing its own. Then a new
  session in a project would start with nothing, and the project page would be a list of
  permissions nobody uses by default. The issue asked for "a session created in the project
  receives that selection"; the allow list falls out of it.
- A duplicate keeps the source's list when it stays in the same project and follows the new
  project otherwise. A scheduled session's `secretIds` can change too; its template follows (#301,
  below).

## Delivery into the pod

At every spawn the backend writes two secrets for the session from the store and the selection:

- `sessionsecrets-<id>` holds the **files**. It is mounted whole at `$HOME/.secrets`, read-only,
  without `items` or `subPath`. That is what lets the kubelet replace a changed file, add a new one
  or remove one in a running pod (within its sync period, about a minute). It is created, possibly
  empty, for every session, so a secret allowed while the session runs appears without a restart.
- `sessionenv-<id>` holds the **variables**, referenced one by one from the agent container's `env`
  with `secretKeyRef` (optional, so a variable removed in between leaves it unset rather than the
  container stuck in `CreateContainerConfigError`). Variables are fixed when the container starts:
  a changed or added variable reaches the session at its next start, and a removed one stays in the
  running process until then. Pause the session to revoke one at once.
- Only the agent container gets them; the git clone init container and the helper containers of
  docs/session-containers.md get none. `AGENTHUB_SECRETS_DIR` names the directory and
  `AGENTHUB_SECRET_ENV` the variables (names only).
- Whenever a secret, a project's selection or a session's selection changes, the copies of every
  affected session that has ever been spawned are rewritten (`SyncSessionSecretsAsync`). A session
  that never ran gets them at its first start.
  A copy whose session row is gone (a delete that failed half-way) is removed by the same pass,
  also when only one of the two is left.

At startup the common entrypoint narrows that list to names actually present in the
container, because an optional reference may have disappeared. The sessions server
uses the list for both tools. Cursor, Codex and OpenClaw pass the list through their
filtered MCP environments by reference. Checking only the server process missed
variables that the agent had. Forwarding each variable would unnecessarily share its
value with another process. A name confirms presence, not the version of its value.

### One writer per session

Everything that writes or deletes a session's copies goes through one method, as the holder of a lock
per session (`ISessionSecretCopyLock`, a Postgres advisory lock in key space 4, so it holds across
replicas). The store, the selections and the grants are read after the lock is taken, and the copies
are written before it is released. Deleting a session removes its copies and its row under the same lock.

- **Order.** A caller may hold the lifecycle lock or the execution fence when it asks for this one.
  A holder of this one asks for neither, and never for a second copy lock.
- **A sync waits for the writers it cannot see.** A first start may be about to create its copies, and
  they are not listed yet. The sync therefore first waits, in one query, until every writer the
  owner's sessions had at that moment is done.
- **Connections.** At most four of the query pool are spent on the lock; `maxPoolSize` has to be at least 2,
  and the backend does not start with less. *Rejected: the lock pool.* The
  caller usually holds one of its ten connections already, and ten callers waiting for an eleventh
  would block each other. *Rejected: a third pool*, which would take two replicas and a surge pod
  over a managed database's 100 connections.
- **Writes also carry the `resourceVersion` that was read**, for a replica of the previous version,
  which does not take the lock during a rolling update. After five conflicts the copies are withdrawn,
  as after any other failure (#303). *Rejected: relying on the `resourceVersion` alone.* A replace that changes
  nothing keeps it, and a copy that does not exist yet has none. *Rejected: bumping it on purpose*; the restart hint
  compares it with the pod's (#255).
- **A lost lock is followed by another pass** under a new one, from sources read again, at most twice.
- **No answer is not a refusal.** When a write ends without an answer, or the lock keeps getting lost, the
  session counts as pending (503 `secret_copies_pending`), even if the withdrawal worked.
- **A regular pass over all sessions.** Two and ten minutes after a backend starts, and every 30 minutes from then on,
  it brings the copies of every session up to date (`SessionSecretCopyRepairService`). This covers a rolling
  update, during which replicas of the previous version write without the lock, and a backend that ended in
  the middle of a write, also when another replica carries on alone. Nothing has to be done by hand. The delay is `AgentHub:SecretCopyRepairDelaySeconds`; the second pass
  comes five times as late. *Rejected: an upgrade step in the release notes*, which would be skipped. *Rejected:
  detecting the last old replica*: the backend has no access to its own namespace's pods.
- **The stored owner decides.** Under the lock the session is read by its id, and its copies are written for
  the owner it has then, whoever's sync found them. An owner handover (docs/apikey-handover.md) moves
  only the database row, so it also rewrites the moved sessions' copies, and the regular pass does so for any
  that still carry another owner's label. A writer reads the owner once more before it gives the lock back and
  writes again if it changed. *Rejected: holding the locks of all moved sessions over the handover's
  commit*, which would make it wait for every one of them and hold them for as long. *Rejected: leaving it to the next resume.*
- **Deleting an account** waits for running writers after the rows are gone, before the secrets are deleted by label.
- **Grants have a write of their own** (`TryUpdateSecretGrantsAsync`), conditional on what was read; saving
  the whole session record leaves them alone.
- Failures are logged by kind and status only.

*Rejected: mounting the user's store into the pod.* A session that should see one secret could
then list the others in the mounted directory. *Rejected: one per-session secret for both kinds,*
mounted for the files: every variable would have been on disk a second time. *Rejected: the
entrypoint exporting the files as variables*: a custom image runs our entrypoint too, but the
values would then sit in PID 1 just the same, with an extra copy step and no live update either.

## Keeping values out of what other people read

| Where | What happens |
|---|---|
| API and listings (`/api/secrets`, `/api/remote/credentials`) | names, delivery, description only |
| Logs | the backend logs the secret id and, for a failed write, its kind and status; never a name or a value |
| State archive | only each driver's state directory is archived (docs/state-archive.md); `~/.secrets` is outside every one |
| Files pane | `upload_file` only accepts files under the workspace or the managed output root after `realpath`, so `~/.secrets` and any symlink into it are refused (`files-paths.test.js`) |
| Scrollback and transcript uploads | the session agent masks every value in what it uploads (`common/secret-mask.js`): the scrollback buffer itself once per persistence tick — so a value the PTY delivered in two chunks is caught and a reconnecting client is replayed the masked text — and the transcript on its way to the hub and to object storage, the latter through curl's stdin rather than a second copy in the shared `/tmp` |
| Chat relays | the backend masks the `notify` message with the values in the session's own copies (`SecretMask`), because Codex's and Cursor's turn hooks send the agent's last message |

**Failed Kubernetes calls are logged by kind and status.** Secrets are created and replaced only through
`KubernetesSecretWrites`, whose errors keep the status that callers decide on and nothing else. For every
other call, the logger factory (`KubernetesFailureLogging`) does the same to any exception that is or
contains a Kubernetes API failure, before a log provider sees it; stack traces stay. *Rejected: doing it at each
catch*, which a new log line can forget. *Rejected: an exception handler in the request pipeline*, which
does not see background services.

**A refused pod is explained in fixed words** (`KubernetesRefusal`): a session's start, the check before new
resources apply, a helper container and a restart after an interruption. The answer decides the category
(quota, LimitRange, pod security, webhook, policy, invalid specification); only resource and field names on a
list and the LimitRange's value are taken from it. Reasons stored by earlier versions are read in the same
wording and rewritten at the next start (`StoredFailureReasons`). *Rejected: passing the message on with known patterns removed*, because a message can quote any part
of the pod in any form. The cost is that a policy's own explanation is found at the policy, not in the web app.

Proof for both: `tests/SecretWriteFailureProof`.

Masking replaces a value, its JSON-escaped form and each line of a multi-line value with
`[secret:NAME]`. Values shorter than eight characters are not masked: "1234" would be replaced in
every number and still give the value away by where the gaps are. Verified with the real
`common/server.js`, real curl and a kubelet-style `..data` mount: on main all four uploads carried
the file value, a PEM and an environment value; with the masking none of them did.

- **The CLI's own transcript is not changed**, only the text returned or uploaded. The agent resumes
  from that file, and a replaced value there would be gone from its memory of the conversation.
  The state archive therefore still holds whatever the agent itself printed; it is uploaded to the
  owner's own object storage prefix and read only by a resume.
- **History is masked before delivery**, including a WebSocket scrollback replay before the first
  persistence tick and the pod's live transcript endpoint. The endpoint refreshes projected file
  values on each read. Its size and next-offset headers count the original file's UTF-8 bytes;
  replacement markers can have different lengths, so counting the response bytes would skip or
  repeat records. Expanded responses still fit the backend's 8 MiB limit, ending at a whole record.
- Masking the pod's history outputs once covers the Workspace live follow and conversation API;
  persisted copies feed share links, remote transcript reads and MCP transcript/log tools. Chat
  notifications retain the backend's session-secret mask because hooks can bypass this transport.
  Rejected: masking only the Workspace controller, which leaves the other readers exposed, and
  rewriting the native file, which changes what the agent resumes from.
- **The live terminal is not masked.** The person watching it is the owner or someone the owner
  gave terminal input, and either can read `~/.secrets` from that terminal anyway. A collaborator
  with terminal input can read everything the pod holds; the sharing dialog has to say so.
- **A message from one agent to another has the names instead of the values.** The hub replaces the values of the
  sending session that the normal masking rules cover (eight characters or more) before it stores the message, so the inbox, the delivery into the running agent and the notice
  have one text. The sender is told (`note` in the answer of `agent_send`), because it would otherwise believe that
  the value arrived; a peer that needs it asks with `secret_request`, or the project gets the secret. When the
  session's secrets cannot be read, the message is refused with an answer that asks to send it again, and nothing is
  stored. Messages a person writes, in the web app or with a personal token, stay as written.
  Rejected: replacing the values where a message is read, because the receiving session would need the
  sender's values to recognise them, and storing the message as written when the secrets cannot be read, because a
  delivered message cannot be taken back. The same holds for the title, prompt, description and system prompt that an
  agent gives a session it starts (`session_create`); that session gets a secret through `secretIds`. `mcpConfigJson`
  and repository addresses stay as given, because the new session signs in with them. The cost is that an agent cannot pass a value on in a message on purpose.
  Time: 200 sends in a row against a real API server on one machine took 18 to 24 ms each (median) without reading
  the secrets, and 25 to 30 ms with it. The notice needs the same values, so they are read once for both.
- An agent can still copy a value into the workspace and upload that file, or send it anywhere its
  network policy allows. Secrets are for an agent the owner trusts with them; the masking keeps
  them out of the records, it does not make the agent unable to use them.

## Token scopes and spawning

`api_tokens.allowed_credentials` gains a `secrets` part, in the format of docs/credential-scopes.md:

```json
{ "providerAccounts": { "claude": ["*"] }, "gitPats": ["*"], "secrets": ["3f9a1c2b7e0d4a61"] }
```

An allow list like every other part: missing means none, so a token restricted before secrets
existed hands out none. `["*"]` allows every secret, including ones stored later. A restricted
token creating a session:

- names secrets → each must be allowed, otherwise `403 secret_not_allowed`. The names are checked
  before any id is looked up, so the token learns nothing about ids it may not use;
- names none → gets the allowed part of the project's selection, written out as an explicit list.
  Left at `null` the session would follow a project selection the token never saw.

`GET /api/remote/credentials` lists the allowed secrets by id, name and delivery.

**A session spawned over MCP carries at most what its parent has.** Without a list the child
inherits its parent's ordinary selection and grants enabled for inheritance, again as an explicit list (`null` would follow the
project, which may select more than the parent was narrowed to); a child placed in another project
keeps only what both select. Asking for a secret the parent does not have is `403
secret_not_allowed` — refused rather than dropped, so the agent learns why the child lacks it.

## Asking for a secret: `secret_request`

An agent that needs a secret it does not have calls `secret_request` on `agenthub_sessions` with
a name, `env` or `file`, and what it is for. It does not ask in the conversation, where the answer
would be recorded for good.

1. The backend checks the name against the same rules as a stored secret (reserved variables
   included). If the session already has a secret of that name, the call is answered at once.
   Otherwise a request is opened (`secret_requests`, Postgres, because the tool polls through one
   replica while the owner answers through another).
2. Opening it is the pending-question path. The session is flagged as waiting, which is the badge,
   and every chat relay posts it as a `question` with a link to
   `<FrontendOrigin>/settings/secrets?request=<id>`. The agent's purpose text, prepared once before it is stored, goes into that message
   as one bounded line, so it cannot add lines that look like the hub's own. In the web app the
   session shows the request next to its permission prompts.
3. The owner opens the link. The form is pre-filled with the name, delivery and purpose, or opens the
   stored secret of that name, whose value can be kept. Saving stores the value, then grants the
   secret to this one session. The link is taken off the address afterwards.
4. The tool polls until the request is answered or `waitMinutes` (default 10, at most 30) have
   passed; on a timeout it closes the request itself. It returns `provided`, with the name, the
   delivery and where to find the secret, or `not provided` for a refusal or a timeout. A file is
   waited for until the kubelet has put it into the pod. A variable is set from the next start, and
   the Settings page offers the owner a restart (pause, then resume) in two steps. Neither the hub nor
   the tool ever handles the value on the agent's side; the tool does not even read the file.

**A grant is per session and kept apart from the selection.** `sessions.secret_grant_ids` adds to
whatever the selection gives, even beyond the project. The owner answered this session's own
request, and widening the project for every session would give it to agents that never asked. The
edit dialog's compatibility field `secretGrantIds` only revokes. The owner can now replace
`secretGrants` explicitly, as described below.

**Asking alone cannot widen a limit.** A session created by a restricted token, or spawned by
another session, records a ceiling at creation (`sessions.secret_ceiling`): the token's secrets,
or the parent's at the moment of the spawn. A grant outside it is `403 secret_not_allowed`. The
field is set by the hub only and is ignored in a request body; otherwise the caller could lift its
own limit.

**The owner's answer widens it by that one secret (#330).** Until #330 the ceiling refused request
answers as well. Every session an agent spawns has a ceiling, and a secret typed in to answer a
request is new, so it was never inside one: the answer came back `403`, the value stayed stored,
the session got nothing, and the request stayed open. The page did not say so either, because the
error was shown inside the form that saving had just closed. Now an answer adds the secret to the
ceiling of the requesting session, and to nothing else. Only a signed-in person can answer
(`/api/secret-requests` is not reachable with a personal API token or a session's callback
token): the owner, who could have created the session with the secret in the first place, or a
collaborator, who can add nothing but the value they type (#827). A session spawned from it later still gets at most what it holds. A refused answer (a name
clash, a scheduled session) leaves the form open with the error and the typed value, and the request
stays open for another try.

**Storing and granting are one call.** The form used to store the value through `/api/secrets` and
then answer with its id, so a refused grant left a stored secret nobody had been given. Now
`POST /api/secret-requests/{id}/provide` takes the secret itself. A new secret is stored, granted,
and removed again if the grant is refused. For an existing one the hub first
checks, without writing, that the session can take it with its new name and value, so a refusal changes
nothing that other sessions receive. Then the value is stored, and the grant comes last. The grant writes the
session's copies, so they hold only the value the answer is about, and the answer counts as delivered only once
they were written; `SecretRequestDeliveryTests` watches every such write. Answering with
`secretId` alone, for a secret stored before, still works.

**A request is claimed before anything is written (#827).** The value used to be stored and delivered
first and the request closed last. In between somebody could refuse it, or the agent give up, while the
value was already in the session; a connection that broke there left it delivered with the request open.
Now `SecretRequestAnswers` first moves the request from `pending` to `providing`, in one `UPDATE` that
holds across replicas. Of several answers, refusals and an expiry exactly one gets it.
- While an answer is being delivered, another one or a refusal gets `409 request_busy`, afterwards
  `409 request_closed` with who answered. Both are shown; the page keeps what was typed while it is busy.
  Everywhere else the request still counts as open.
- The writes do not end with the caller's connection. They have a limit of their own (60 s), after which no
  further step begins. A write to the session's copies that was already sent is waited for, however long it takes.
- If one fails, what the answer wrote is taken back: a new secret is deleted, a grant and a widened ceiling
  are withdrawn, the session's copies are rewritten. Only then is the request open again. The answer's name is
  written with the claim, so another replica can do it for a hub that died: `SecretRequestRecoveryService`
  takes over claims older than three minutes.
- The grant carries the names of the answers it exists for, stored in the same write. An answer takes back only
  its own name, and the grant goes with the last one; a grant the owner gave is never touched. *Rejected: noting with
  the claim whether the session already had the secret.* That can change before the grant is written.
- Three minutes do not prove that the hub is gone; it may only be slow. Two can then be at work on one request. Only the
  one with the claim completes or reopens it.
- The grant is written in one database transaction that first locks the request's row and checks the claim. A takeover
  either comes first, and nothing is granted, or waits and finds the grant. *Rejected: leaving it to the slow
  one to take its grant back.* When that fails too, no request is left that would remind anybody of the grant.
- An answer's undo never removes a grant without its name: those from before this was recorded, inherited ones, and
  those the owner gave. Saving the session's secrets makes every grant in the list the owner's own. A new
  secret that a session, a project or another answer uses by then stays stored.
- Saving a project's or session's selection waits for the removal of such a secret and is refused if it is
  gone, as if it had been removed before; a selection saved first keeps it. The removal leaves the id in
  `removed_answer_secrets` for a day, because a save has checked its ids before it gets here. *Rejected: one lock from
  that check to the save.* An edit already holds a connection for the session's lifecycle lock, and waiting for a
  second one could block all of them.
- An agent that gives up waits up to 20 s for an answer in progress. After that the answer no longer stands
  and is taken back. A stored secret that was given a new value on the way keeps it, and the page says so.
- The page does not claim that such an entry never arrived: a file can be read before it is taken back. The hub
  answers with what it knows, `cleanup` (`none`, `done`, `pending`) and `replaced`, also in the `503
  secret_not_delivered` of a failed write. While a late entry is still in the session, the record shows the request as
  expired with `cleanupPending`, and the agent asking again gets no "provided" for it.
- *Rejected: a transaction around it.* The value goes into Kubernetes secrets, which no database
  transaction can undo.

**Who can widen a ceiling.** Only this call does, and only for the requesting session, with a
non-inheritable grant. Checked against the real backend in API-key mode
(`tests/SecretRequestProof/repro.mjs`, 20 checks):
- the callback token of the requesting session and of its parent, sent as `Bearer` or
  `X-Agent-Token`, gets `401` on `/api/secret-requests/{id}/provide`;
- the agent's own spawn of a child asking for the answered secret, or for one outside the ceiling,
  gets `403`: the answer is not inheritable unless the owner later says so in the session's grants;
- the ceiling grew by exactly the answered ids.

- *Rejected: leave the ceiling alone and tell the owner to grant the secret to the parent first.*
  The parent's grant does not reach a child that is already running; its ceiling was fixed at the
  spawn. The owner would have to recreate the session to answer a question it asked.
- *Rejected: drop the ceiling of a session once its owner answers anything.* That would turn one
  answer into consent to every secret the parent or token was kept from handing over.
- Grants set in the edit dialog still stop at the ceiling. They are a list the client sends, not an
  answer to the agent's request for one name.

- *Rejected: the backend handing the value to the tool.* It would put the value into the MCP
  result and from there into the transcript, the one place the whole flow exists to avoid.
- **A stored secret is replaced only by a choice that names it (#827).** The card lists the secrets stored under
  the requested name with their description and date. A typed value becomes a new secret unless the owner
  picks one of them under "Save the new value as". *Rejected: replacing the only namesake.* The list
  can arrive after the owner has started typing, the name can belong to something else, and the new value
  would have gone to every session that uses it. Settings starts with a new
  secret too, offers the stored ones by their description, and keeps what was typed when the owner changes over.
- *Rejected: a value field in the chat relay.* The relays post into channels that outlive the
  session and are read by others; they carry the link, nothing else.
- **Answered in the conversation (#827).** The session shows the request as a card with its own field
  directly above the message field, and answers with the same `provide` call as the form in
  Settings → Secrets. The value lives only in that component's memory until the hub has it: it is not
  a message, so it never enters the composer, its saved draft, the terminal or the transcript. The chat
  relays still post the link to the form. `tests/UiRedesignProof/secret-card.mjs` searches every
  request, frame, response, log and storage for the value.
- **In a shared session (#827).** Everyone the session is shared with by name sees the request.
  - **A collaborator can enter the value or refuse.** They can already type to the agent, and could give
    it the value there, where it would stay in the transcript.
  - **A viewer sees the name, the purpose and who can enter it**, without a field. An answer sent past the
    page gets `403`. Someone without access gets `404`, a list gets nothing. Holders of a link see nothing:
    a link names no person, and the record below has to.
  - **The value goes to the session owner's store**, granted to this session only, like the owner's own
    answer. The session reads its secrets from there, and the owner can rename, reuse or delete it.
    *Rejected: the collaborator's store.* The session would depend on somebody who can lose access to it.
  - **The owner keeps eight places free for their own use.** A collaborator can add a new
    entry while the store has fewer than 24 entries. Owners can use all 32. The locked write
    checks the count because two sessions can answer at once. The refusal gives the same
    advice as a name conflict, keeping the owner's other entries private.
  - **It is always a new secret.** An id is refused with `403`: it would hand the session a secret the
    owner stored for something else, or replace a value other sessions use. Name and delivery come from the
    request, not from the caller. A name conflict is told without the ids and titles the owner would read.
  - **Who answered is recorded**, never the value: `secret_requests.answered_by`, readable by everyone who
    can see the session under `GET /api/secret-requests/history?sessionId=`. The secret's description says
    "Entered by bob" in the owner's Settings, also after the session and its requests are deleted.
  - **The owner is told in the web app**, in the session and next to the secret, not by a chat message.
    *Rejected: a message.* The request was announced already, and nothing is left for the owner to do.
    Answers by others, refusals too, stand below the card with who and when until this person closes them,
    also when they came while the page was closed. The browser keeps only the time up to which they were seen.
    The whole record stays in the session's ⋯ menu under "Secret requests".
  - **If two answer at once, the first wins,** and the other one's value is never written.
  - `tests/UiRedesignProof/secret-shared.mjs` proves it with three signed-in people.
- **The session keeps saying "Your turn" while a request is open.** Opening a session clears its waiting
  mark, because a question counts as seen then. A request does not: the agent stays in its call, and the
  lists showed it as running. A new turn, an answer and an expiry follow the same rule, and an open decision
  counts too (`SessionQuestionFlag`).
- *Rejected: writing the value into the message field behind a mask.* The composer saves its draft in
  the browser and sends what it holds to the agent, the two places the value must not reach.
- *Rejected: growing the project's selection on a grant.* See above; the owner can still add the
  secret to the project afterwards if every session there should have it.
- In an interactive session a built-in MCP tool goes through the usual tool approval first, so the
  owner may see an approval prompt for `secret_request` before the secret question itself.
- At most five requests of a session can be open at once, and asking again for an open name waits
  on the same request; an agent in a loop cannot flood the relays.

Verified end to end in this pod. The real `agenthub_sessions` server ran over stdio with a real
session's callback token against the real backend (real Postgres, the API server rig), and the
owner answered in real Chromium through the banner and the pre-filled form. A watcher stood in for
the kubelet, copying the session's secret into the directory.
- The request was open and the session flagged as waiting; the link opened the pre-filled form.
- The tool returned `provided` with the file's path once the file was there, and no value. The file
  held the value typed in the browser.
- `secrets_list` showed it; the waiting flag was cleared; the grant was recorded.
- A refusal came back as `not provided`; a reserved name never reached the owner; no response the
  browser received carried the value.

## The web app

- **Settings → Secrets** is a tab of its own rather than a card in Credentials. Credentials are
  logins the runtime knows how to use; a secret is something the owner hands the agent, with a name
  and a purpose the agent sees. A value field is never filled from the store, an edit without a value
  keeps the stored one, and the typed value is dropped from the page once saved. Since #253 the
  name can be edited: the edit carries the id, so a renamed secret stays selected wherever it was.
  Before, the name was the identity, and a rename would have been a new secret that no project or
  session selected.
- **The project selection is a dialog on the project in the sidebar** (the key button next to
  rename and color), the same place every other project setting is changed. The session dialogs
  show their secret control under the project field, because what it starts from depends on it:
  the project's selection inside a project, nothing outside one, and the hint says which applies.
  Both use the one control described in "One control for a secret" below.
- **The token scope editor** lists secrets like git tokens. A token that ticks none is stored
  without a `secrets` part, exactly like a token restricted before secrets existed.
- **The share dialog says** that anyone with terminal input can read the session's secrets: the
  masking covers what is stored and relayed, not a live terminal.
- **Each stored secret shows where it is used (#254)**: the projects whose selection holds it, and
  the owner's sessions that receive it, each marked with how it got there: via a project, selected
  for it, granted directly, inherited from its parent, or requested by the agent. "Passed to child
  sessions" is added for a grant marked for inheritance. A session name opens the session; a project
  name opens that project's secret selection, since a project has no page of its own. The armed
  Remove button says how many sessions lose the secret. The list comes from what the hub already
  reports: `effectiveSecrets` of each session (with provenance) and `secretIds` of each project.
  - *Rejected: a usage endpoint of its own.* It would be a second reading of the selection,
    ceiling and inheritance rules, and the one place it could disagree with what the session view
    shows. Sessions shared with the owner by someone else are left out; they hold their own
    owner's secrets.
  - Verified in real Chromium against the real backend (`tests/SecretUsageProof`). Every kind of
    use was produced through the real endpoints, the child through the agent's own spawn endpoint
    and the request through `secret-requests`.

Verified in real Chromium against the real backend (auth-off development mode, real Postgres, the
API server rig): a file secret typed in Settings reached the `sessionsecrets` copy of a session
created in the browser, the unticked variable did not, the project and token scope stored the
ticked ids, and no page and no API response carried a value.

## What needs a real pod

Verified against a real kube-apiserver with the chart's RBAC, as the backend's service account, and
real Postgres: the store and its concurrent writes, the pod being admitted under the namespace's
Pod Security level, both copies, live rewrites on rotate, narrow and delete, the masked relay text,
no value or name in any log line, and the account purge. What only a kubelet shows — files
appearing and changing in `~/.secrets` of a running pod, the variables in the agent's environment —
was verified later with a real kubelet (#255, below).

## Changes reaching a running session (#255)

Every change that alters what a session receives rewrites its two copies at once
(`SyncSessionSecretsAsync`, `UpdateSecretCopiesAsync` for a request answer): a grant or revoke,
a new value, a rename, a deleted secret, a narrowed project. A copy is replaced as a whole, so a
renamed or revoked key is gone from it rather than left next to the new one. From there:

- **Files follow by themselves.** The copy is mounted whole, and the kubelet swaps its `..data`
  link on its next sync. Measured on a real kubelet (k3s 1.34 defaults): 60–85 s for a grant, a new
  value, a rename (old name gone, new name there), a revoke and a deleted secret.
- **Variables do not.** A container's environment is fixed when it starts. The pod therefore records
  the `resourceVersion` the variable copy had when it started, in the annotation
  `agenthub.dev/secret-env-version`. The API server does not bump a `resourceVersion` for a replace
  that changes nothing, so a different version now means exactly that a variable was added,
  removed, renamed or given another value since the start. This was checked on a real API server: a
  file-only change and re-saving a variable with its value did not mark the session.
  `SessionInfo.secretsPendingRestart` reports the difference. The owner sees it in the session
  view, the sessions list, the edit dialog and Settings → Secrets after a save or removal, each with
  the restart: `apply-resources`, which now restarts for pending variables as it does for pending
  resources. It goes through the same pause → archive check → resume, so the conversation continues.
- A request answered with a variable reports `restartRequired` from the same comparison. Before,
  it asked whether the running container referenced the variable's name, which says nothing about
  the value: a variable renamed onto that name, or given a new value, was reported as already there.

- *Rejected: a hash of the variables in the annotation.* Anyone allowed to read pods could test
  guesses of a short value against it.
- *Rejected: restarting automatically.* A restart interrupts a turn in progress, and an autonomous
  session resumed from its prompt may repeat work it already did outside; the owner decides.
- *Rejected: the entrypoint re-reading variables from a file.* Only processes started after the
  change would see them, and the agent CLI, the one that matters, is not one of them.
- A pod started before this change has no annotation and reports nothing pending: unknown is not
  the same as changed, and a note on every older session would teach the owner to ignore it.

Verified with a real kubelet (`tests/SecretLiveSyncProof`, 23 checks). The setup: the branch's
backend as the chart's service account, k3s in a QEMU guest, real Postgres, and memcached:alpine
running as uid 1000 on a read-only root filesystem in place of the agent runtime. The process's own
environment was read from `/proc/1/environ`, the files with `kubectl exec`. Not covered: the
restart through `apply-resources` itself, because the rig has no object storage for the state
archive. The proof shows that it attempts the restart for pending variables, and restarts with
pause and resume.

## Found on the way

`DeleteUserSecretsAsync` (the Kubernetes part of the account purge) used `deletecollection`, which
the chart's role does not grant. Against the real API server the call was refused with 403 and the
purge stopped before it reached object storage. It now lists by the owner label and deletes one by
one with the verbs the role has.

## Explicit session grants (#209)

The owner can now set `secretGrants: [{ secretId, inheritToChildren }]` alongside `secretIds`
when creating or editing a session. The list replaces the grants; `[]` revokes them all and
omitting it leaves them unchanged on edit. It does not widen the project selection or change
what an explicit `secretIds` list may select. The older `secretGrantIds` edit field remains a
revoke-only compatibility path. A duplicate starts without grants unless its owner explicitly
chooses them in the duplicate dialog.

**Inheritance defaults to false.** Giving a credential to one agent must not silently give it to
agents that it starts later. This applies to existing request grants too. The persisted grant
column accepts its old string-array form and reads it as `requested`, non-inheritable grants;
new writes store the id, inheritance flag and service-assigned origin. No database rewrite or
additional copy of a value is needed. Inherited grants additionally record their source session;
clients cannot supply that link. The editor can explicitly make an inherited grant direct.
Saving a changed grant list is an owner approval of its entries; other edits omit that list.

A spawn receives the parent's effective project/session selection plus grants marked for
inheritance, narrowed by an explicit child list if supplied. An inheritable grant stays a grant
when the child joins a different project, with origin `inherited`; its inheritance flag remains
set for further descendants. A grant with inheritance disabled cannot be requested by id to
bypass that choice. Every child still records an immutable ceiling contained in what its parent
currently holds. Delivery intersects this ceiling too, so moving the child to another project or
changing a project's selection later cannot widen it. Revoking a parent's grant removes inherited descendant grants and rewrites their copies live.
A grant the owner gives the child directly is independent and survives the parent's revocation.
Disabling inheritance or deleting the parent also ends inherited access. Revoked inherited grants
are removed even from unstarted sessions so regranting a parent cannot resurrect old child access.

Restricted token creation and grant updates check every grant id against the token's secret
scope before looking up secrets. Existing session ceilings also constrain owner grant updates;
a request answer widens the ceiling by the answered secret only (#330, above). The agent's spawn endpoint rejects owner-grant fields; it only attaches
inherited grants computed by the service. A client cannot supply provenance or a ceiling.

`secrets_list` reports `provenance` (`project`, `granted`, `inherited`, `requested`) and
`inheritToChildren` without values. Edit session and the ⋯ session details show the same origin for effective secrets;
one control edits both (#329, below). `project` labels the
ordinary selection path, including explicitly selected secrets outside a project. When a secret
is both selected and granted, the grant origin is shown; removing that grant leaves the ordinary
selection in effect. Grant changes refresh the session's copies through the existing delivery
path. Files update live; environment variables require the next start. For a scheduled session
the next start is the next run, and grants and the selection change like any other session's.

### One control for a secret (#329)

Until #329 every session dialog had two controls for one question: ticks for the selection
(`secretIds`) and, below them, the three buttons of #233 for the grants. A secret could be ticked
in one and "Not allowed" in the other, and the project dialog had ticks only. Now each secret
has one segmented control, in the new, edit and duplicate dialogs and in the project dialog
(the session view had one too until #684 moved grant editing into Edit session only).

In a session it has three levels and edits both stored fields. The mapping follows what the hub
already does: a spawn passes the parent's selection on, and `secrets_list` reports
`inheritToChildren` for a selected secret. A selected secret is therefore one that also reaches
child sessions.

| Shown | Stored |
|---|---|
| Not allowed | neither selected nor granted |
| This session | a grant without inheritance, not selected |
| Also child sessions | selected, or a grant with inheritance (or both) |

| Chosen | Written |
|---|---|
| Not allowed | out of the selection, grant removed |
| This session | out of the selection, a grant without inheritance (an existing grant keeps its origin) |
| Also child sessions | an existing grant inherits; otherwise back into the selection where the selection can hold it (all of a project's secrets back in = follow the project again); otherwise a grant with inheritance |

Every stored combination shows exactly one level. Choosing the level already shown changes
nothing, so a dialog nobody touched sends neither field, as before (`lib/secrets.test.js`
covers every combination). Nothing in the API or the database changed. Edit session sends
whichever of the two fields changed with its other changes.

A session that follows its project and gets one of the project's secrets lowered stops following
it. Its selection becomes an explicit list, and a secret the project adds later no longer reaches
it. The control says so under the list while the selection is narrowed. Setting every project
secret back to "Also child sessions" restores following. *Rejected: a per-secret exception that
keeps following the project.* There is no stored form for it, and adding one would change what
`secretIds` means for every client.

In the project dialog the control has two levels, "Not allowed" and "Sessions in this project".
A project's selection is all or nothing per secret, and it already passes to the child sessions
started in the project. A "this session" level has no meaning there, so it is left out rather
than shown disabled.

- *Rejected: keep only the grant buttons and drop the selection from the dialogs.* A session in a
  project would then have no way to narrow the project's selection.
- *Rejected: "Also child sessions" always as an inheriting grant.* Raising a project secret back
  from "Not allowed" would then turn a session that followed its project into an explicit list
  plus a grant. It would stop following later project changes for a choice that looks like
  undoing a click.
- Verified in real Chromium against the real backend (`tests/SecretGrantControlProof`).

### Removing a secret fails closed (#303)

A delete, a narrowed project selection or a deleted project removes a value from the sessions'
copies. The copies are what a running pod's files, and every scheduled run, read. A copy that
keeps the value therefore keeps handing it out. Before #303 a delete went through the lenient
sync, which logged a failed copy rewrite and answered 204. The first failure also stopped the
loop, so the remaining sessions were not rewritten either.

- A copy that cannot be rewritten is withdrawn: both of that session's copies are deleted. Without
  copies the session receives nothing. Its volume and variable references are optional, so
  nothing fails to start. A resume writes the copies again. The sync also lists sessions with a
  live agent pod and scheduled sessions, not only sessions with copies. A later sync therefore
  gives a running pod its files back, and a schedule's runs their copies, without waiting for a
  spawn that neither goes through. Every other session is still brought up to date.
- A withdrawal is not silent. It takes all of the session's secrets, not only the deleted one, so
  a running agent's files disappear until the copies are written again. `secretsWithdrawn` is
  derived at read time: a live pod that recorded its start, or a schedule whose template has the
  variable block, but no variable copy. The session's ⚠ problems indicator lists it with **Write secrets again**
  (`resync-secrets`, the strict sync, nothing restarted), the sidebar marks the session, and
  Settings → Secrets lists it after a change.
- **What this does not cover: a running process's environment.** Fail-closed applies to the copies,
  so to files in a running pod and to every pod or run started from now on. A variable is fixed
  when the container starts, so a running agent keeps a deleted variable's value until it
  restarts, as for any change in #255. A missing variable copy therefore counts as
  `secretsPendingRestart` for a pod that recorded its start, so the #255 restart (`apply-resources`)
  is offered with the note "including any secret deleted since it started". Before #303, a missing
  copy reported nothing pending and the restart was not offered. Pause the session to remove the
  value at once.
- Only when the withdrawal fails too does the request answer 503 `secret_copies_pending`. That is
  the one case where a copy may still hold the value. The store change has happened, and Settings →
  Secrets keeps the notice with **Retry**. A repeated delete runs the strict sync again, even
  though the id is already gone from the store. Before, a repeat found nothing to remove and
  returned at once.
- Saving or rotating a secret keeps the lenient sync. The owner's write has happened, and failing it
  would tell them it had not. A copy left with the previous value of a rotated secret is
  outside #303.

Rejected: rewriting the copies before removing the value from the store. A copy computed from a
store that still holds the value can only keep it. Also rejected: answering 503 at the first failed
rewrite without withdrawing. That leaves the value in place exactly when the owner most wants it
gone, and depends on the owner retrying.

### Scheduled templates follow the variable copy (#301)

A scheduled session's CronJob template lists its variable names, as references into the
session's variable copy. The copy is rewritten on every change of the store, a project selection
or a grant. Before #301 the template was not, so later runs missed new variables and kept names
that no longer existed. Now every secret sync also patches a scheduled session's variable block
(`ScheduledTemplateSecrets`, the block a project move replaces, see
docs/session-organization.md). The patch is tested against the resourceVersion and read again on
a conflict.

- The names come from the copy as it stands when the template is patched, not from the sync that
  triggered it. Two syncs that write the copy in one order and patch in the other still leave the
  template matching the copy written last.
- A run in progress is not paused or stopped. Its Job copied the pod when it started, so only later
  runs change. A project move does stop or refuse such a run, because a move also changes the
  run's file access.
- A failed patch does not fail the owner's change, which has happened. The session reports
  `scheduleSecretsOutdated` by comparing the template's names with the copy's at read time. The
  sidebar marks it, the session's ⚠ problems indicator and Settings → Secrets offer **Update schedule**
  (`apply-resources`), and the next sync tries again. A state flag stored on the record was rejected:
  a crash between the copy and the patch would leave it wrong, and the comparison cannot be.
- Revocation fails closed. The copy is rewritten before the template is patched, and a failed
  copy write stops the sync before the patch. A run started from a stale template still names a
  revoked or deleted variable, but the copy no longer has a value for it. Every reference is
  `optional`, so the missing key leaves the variable unset instead of stopping the container
  in CreateContainerConfigError.
- During an unfinished project move the sync leaves the template alone, because the move's final
  patch writes it. A template from before session secrets has no block, so it cannot be updated
  and is not reported as outdated. It has to be recreated.

Rejected: rebuilding the template from the record at each sync, for the reasons the move gives,
and deferring the patch while a run is active. That deferral gains nothing for an already-started
pod, and loses the change if no later sync comes.

Rejected alternatives:

- Widening the project selection would distribute a session-specific credential to unrelated
  agents, and would defeat revocation for this one session.
- Treating grants as explicit selection entries would either violate project validation or lose
  the grant when its project changes. Separate grant metadata preserves both rules.

### One control per grant (#233)

Each stored secret has one three-way switch — *Not allowed* · *This session* · *Also child
sessions* — in the new, edit and duplicate dialogs (until #684 also in a Secrets panel above the
Workspace conversation). It is a
`radiogroup` (arrow keys, Home/End, one tab stop per secret) in the look of the session bar's
Workspace | Terminal | Shell switch. *Not allowed* is the revoke; a new grant starts as *This
session*, so inheritance still has to be chosen. Edit session saves it with the dialog's other
changes, for a scheduled session too; anyone who cannot manage the session sees the effective
list read-only in the ⋯ session details. A secret the
project selects but nobody granted is labelled `project`, so *Not allowed* on its row is not read
as "the agent cannot see it".

- *Rejected: the grant checkbox plus an "Inherit to children" checkbox.* The second box appeared
  only once the first was ticked, so the row moved under the pointer, and the state a child would
  get was split across two controls. Three named states are the only valid combinations.
- *Rejected (#684): a second, save-at-once grant control in the Workspace.* It sat as a row
  above the conversation, and having one control save on click and the same control in Edit
  session save with the dialog was one more way to believe a secret was revoked when it was not.
  Edit session is the one place; its Save offers the restart a variable change needs.
- Inheritance on by default would silently expand access, including for old request grants.
- Letting child agents submit their own grants or treating token grants as unscoped metadata
  would make the grant list an escape from existing credential limits.
- Independent copies for inherited grants would leave credentials in unattended descendants after
  their parent was revoked. Inherited grants retain a service-assigned source-session link; only
  an explicit owner grant on the child is independent. Replacing a child grant list deliberately
  approves its listed grants as direct owner grants; omitted lists retain inherited provenance.


The #209 real-service proof uses actual session, project, token and callback controllers with
Postgres and an isolated API server. It verifies owner grants beyond project selection, spawning
with inheritance off/on, explicit-id bypass denial, cross-project grants, immutable ceilings,
restricted tokens at creation/update, owner isolation and scheduled-session rejection. Admitted
pods have the expected Secret copies. Rotation rewrites those copies; parent revocation removes
inherited child and grandchild copies live, while a directly approved child keeps its grant.
Regranting the parent does not resurrect revoked children; disabling inheritance also revokes.
The rig has no kubelet, so projected-file timing and the running process environment are not
established by this proof. Files follow within the kubelet sync period; variables still require
restarting or pausing the process to revoke immediately.

### Callback token and inline MCP credential masking

The output masker also collects `AGENTHUB_CALLBACK_TOKEN` and credential values from the
session's effective MCP config (`AGENTHUB_MCP_CONFIG`): header values, environment values,
complete URL values, authorization token suffixes, and URL username, password and query values
in encoded and decoded forms. Custom header and environment names work without an allow list.
These use the existing eight-character minimum, raw/JSON-escaped/multiline matching and
`[secret:AGENTHUB_CALLBACK_TOKEN]` / `[secret:MCP]` markers. Commands and arguments remain readable.

The pod refreshes the config when it refreshes secret patterns, so transcript reads, transcript
and scrollback uploads, and reconnect replay use the same values. The relay backend reads the
delivered MCP Secret, falling back to the stored inline config, and uses one extractor shared
with shared-history sanitization. Shared history retains its `[redacted]` marker. Owner/editor
live terminal input echo keeps its existing behavior; altering PTY bytes would break terminal
interaction. This applies to all runtime images and relay providers; shared history is an
Enterprise feature.

Decision: collect credential values where they are supplied rather than guess from header or
environment names. Rejected: masking the complete config as a single string, which misses
separately printed values; masking only complete URLs, which misses their separately printed
userinfo and query values; regenerating gateway config during relay reads, which produces new
tokens instead of masking the values delivered to the session. Existing stored transcripts are
not rewritten. Values transformed into other encodings are outside literal-value masking.

`tests/RuntimeCredentialMaskProof/` exercises the real session transport, upload, replay,
unchanged owner input echo, and the concrete backend hook relay boundary against a stand-in hub.

### Creating a secret while configuring a session (#688)

The inline form saves through the same owner store as Settings. Only the returned metadata
enters the picker. Putting values on the session request would duplicate validation and carry
credentials into a payload used for other purposes. Cancelling the session leaves the stored
secret in place. Deleting it automatically could revoke access somebody has since granted.

A personal save adds a non-inheriting grant. Only an explicit project choice also updates the
existing project's selection, which can affect other sessions immediately. A failed second
write keeps the saved entry available and warns the owner to check project access. Repeating
the store write would create a second secret with the same name.

## Keep granted secrets visible (#698)

The session picker groups rows by the existing three-way level. Looking only at direct grants
would hide project selections, while using the last saved effective list would keep revoked
entries above the library until save. Filtering only the ungranted rows keeps every current
choice visible during search, including namesakes whose IDs distinguish them.

A single disclosure works for any library size. A threshold would make the controls move when
a user adds one more secret. Search and expansion live only in the picker and reset on a move
between groups. The search term can contain a secret name, so it stays out of saved preferences
and drafts. The level control still makes the choice directly, avoiding a second Add step with
an implicit inheritance default.

## Variable changes while the agent runs

Both the request answer and the listing use the same restart signal as the
session page. Compare the version of the environment copy with the version
recorded on the pod. A name in the process proves it was present at startup
but says nothing about a later replacement. Comparing values would require
the tools to read sensitive data. Comparing timestamps would race startup.

The version covers all variables together. Warn that a value may be outdated
without claiming which variable changed. Keep presence separate so a running
agent can distinguish a missing name from a possibly older value. File delivery
does not depend on the environment copy. Older hubs omit the signal and the
tools retain their existing missing-name hint.

## Adding a secret in project settings (#838)

The owner can save and attach one secret immediately. The editor uses the library's
masked value field and the same owner-scoped secret and project routes. It counts
running sessions following the project when the form opens. A session with an
explicit selection, even an empty one, does not follow it. Project sharing grants
no access to this editor. Any future co-owner role needs an explicit decision
about whose library and sessions it can change.

The two writes have different lifetimes. After creation, the form clears the value
and retains the id. Retry reads the current selection and updates only the project,
including when a lost reply left the id already selected. Repeating creation could
store a second secret with the same name. Automatically deleting the first could
remove a secret already in use. Saving the entire dialog would also publish
unrelated edits, so those remain local until Save. The immediate addition survives
Cancel. No project-specific copy of the value or new grant mechanism is needed.

If creation has an uncertain outcome, the form compares the library with the ids
known before the request. It offers Retry for one new matching name and delivery,
asks the owner to choose among several, and keeps the unsaved value when no match
was found. While the library cannot be read, only Check again is available.
A name match alone cannot identify a secret. Before retrying an attachment the
form checks the id, name and delivery again. The latter two determine the variable
or file path. A changed destination needs an explicit choice.
