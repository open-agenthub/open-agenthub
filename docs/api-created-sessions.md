# Sessions created by an API, taken over by a human later

A caller — the REST API, the remote MCP endpoint, or the stdio MCP server — creates a session with
a task, gets a link back, and hands that link to a person. The person opens a terminal on a session
that has already been working. This file records the decisions that made that possible and the
alternatives each one rejected.

## The failure this started from

`AGENTHUB_PROMPT` was only ever passed in the non-interactive branch of each driver. An interactive
session created with a task came up idle and stayed idle until somebody typed, which made
"create a session, hand it over" useless: the person received a session that had done nothing.

The obvious fix — run the prompt through print mode — is wrong. Print mode answers once and exits,
so there would be no live session left to take over. What was needed was the opposite: submit the
prompt *and* keep the REPL.

## How each runtime is given its initial prompt

Every one of the five CLIs can start interactively on a prompt, but no two spell it the same way.

| Runtime | Interactive initial prompt | Verified |
|---|---|---|
| Claude | trailing positional argument | `claude [options] [command] [prompt]` |
| Codex | trailing positional argument | `codex [OPTIONS] [PROMPT]`, help calls it "Optional user prompt to start the session" |
| Cursor | trailing positional argument | `agent [options] [command] [prompt...]`, "Initial prompt for the agent" |
| OpenClaw | `tui --message <text>` | `tui` has no positional; `--message` is "Send an initial message after connecting" |
| OpenCode | `--prompt <text>` | the TUI submits it once the model is ready (`packages/tui/src/routes/home.tsx`, 1.18.35) |

Two rules hold for all five:

- **Options come before the prompt.** Cursor's positional is variadic (`[prompt...]`), so any flag
  placed after it is swallowed as prompt text instead of parsed.
- **Never on a resume.** A restored conversation already contains the task. Submitting it again
  would make a resumed session start its work from the top, which is worse than doing nothing. A
  resume that was *requested* but has no restored state is a fresh start, so there the prompt does
  apply.

## How each runtime is given the caller's system prompt

`SystemPrompt` on the create request is the caller's standing rules for the session, as opposed to
the task. Every one of the five CLIs offers a way to **replace** its system prompt, and every one of
those is a trap: replacing takes the CLI's own tool, sandbox and environment instructions with it,
so a caller adding one line of persona would get an agent that cannot use its tools. Each runtime
therefore uses its *appending* path, and the replacing one is deliberately left alone.

| Runtime | Appending path used | Replacing path avoided |
|---|---|---|
| Claude | `--append-system-prompt` | `--system-prompt` |
| Codex | `$CODEX_HOME/AGENTS.md`, the global project doc | `model.base_instructions` |
| Cursor | `.cursor/rules/agenthub-session.mdc` with `alwaysApply: true` | — (no CLI option at all) |
| OpenClaw | `before_prompt_build` plugin returning `appendSystemContext` | `SYSTEM.md` |
| OpenCode | `instructions` entry pointing at `~/.config/opencode/agenthub-session.md` | a custom agent `prompt` |

Codex's global `AGENTS.md` is additive and provably so: `codex debug prompt-input` renders both docs
inside one `<INSTRUCTIONS>` block — the global one first, then `--- project-doc ---`, then the
checked-out repository's own `AGENTS.md`. A caller's instructions cannot silently drop the rules the
repository ships.

Codex and OpenCode take the *global* location rather than a file in the workspace for the same
reason: with a single repository `AGENTHUB_WORKDIR` **is** the clone, so a file there would either
overwrite the repository's own instructions or leave a stray in a tree the agent is about to commit.
Leaving the project-scoped location free also means a repository that ships its own file still wins,
which is the precedence the CLIs intend.

Cursor is the exception, because it has nowhere else. Its CLI has no system-prompt option and its
rule loader is rooted at the workspace — `.cursor/rules/*.mdc`, `AGENTS.md`, `CLAUDE.md` and
`.cursorrules` are all resolved against the workspace root, with no home-directory or environment
equivalent. So the prompt has to be a file in the working directory. `.cursor/rules/` and not
`AGENTS.md`, because a rule file adds to what the repository ships instead of overwriting it, and
`alwaysApply: true` is what makes the loader treat a rule as global rather than glob-matched —
without it the text would only reach the model when Cursor judged it relevant. The file is named in
`.git/info/exclude` so an agent running `git add -A` cannot commit AgentHub's plumbing into the
user's branch; `.gitignore` would have been the wrong lever, since it is tracked and modifying it is
the very problem being avoided.

OpenClaw's embedded interactive and autonomous runs skip the gateway's bootstrap hooks and do
not pick up the agent directory's `APPEND_SYSTEM.md`. The runtime registers an image-owned prompt
plugin after restoring state. The entrypoint captures the available AgentHub capabilities and the
owner's instructions from its environment before OpenClaw loads any restored config. The plugin
appends that context during prompt build. The entrypoint removes the legacy managed file so it
cannot carry old instructions into a gateway run.

**Writing is unconditional, including the delete.** Codex reads its file from inside the state
directory restored from the session archive. Removing the file on start when the prompt is empty
prevents instructions from an earlier incarnation applying again.

### Changing it later, and copying it

The system prompt started as a create-only field: an API caller set it once and the web app did
not show it at all, so a person taking over a session could neither see the rules the caller had
given nor correct them. It is now a field of the New, Edit and Duplicate dialogs, which needed two
decisions on the backend.

`PATCH /api/sessions/{id}` takes `systemPrompt` with the convention the other optional text fields
use — omitted means unchanged, an empty string clears, anything else replaces, with the same
trimming and 20 000-character cap as on create. The alternative, a dedicated endpoint or a
`clearSystemPrompt` flag, was rejected because the description had already set the pattern and the
edit dialog composes one PATCH body for everything; a second convention in the same body would be
the kind of thing that gets one of them wrong. The change applies on the next start or resume and
not to the running pod, and nothing else was needed to make that true: the value reaches the agent
as a pod environment variable, and the resume path already rebuilds the create request from the
stored record. For a **scheduled** session the field is rejected like the other runtime fields,
because the CronJob carries the prompt in its pod template — accepting the update would change the
record while every scheduled run kept the old text, which is the worst of both. The edit dialog
shows the prompt read-only there and leaves it out of the body, so renaming a scheduled session is
not turned into a 400.

Duplication copies the prompt. The standing rules are part of the configuration being copied,
unlike the conversation they shaped; copying `Prompt` but not `SystemPrompt` had been an oversight
from when the field was added after the duplicate path. The duplicate request may also carry its
own `systemPrompt`: `null` copies the source's, a string replaces it, and an empty string yields a
copy without one (create-side normalization turns it into `null`). The dialog always sends the
field, prefilled from the source, so a prompt the person deletes there is dropped and not quietly
copied back in.

## Folder-trust dialogs, which are what actually blocked this

Three of the five CLIs stop an interactive session on a trust question before running anything.
Print mode skips it, which is why autonomous sessions never hit this and why it only surfaced once
interactive sessions were given work to do. With nobody at the terminal the session sits on a dialog
instead of working, and the person who receives it an hour later finds no progress.

| Runtime | Dialog | Pre-accepted by |
|---|---|---|
| Claude | "Quick safety check: Is this a project you trust?" | `projects.<dir>.hasTrustDialogAccepted` in `~/.claude.json` |
| Codex | "Trust this folder? Codex can read, edit, and run files here" | `[projects."<dir>"] trust_level = "trusted"` in `$CODEX_HOME/config.toml` |
| Cursor | workspace-trust prompt | `--trust`, which the non-interactive branch already passed |
| OpenClaw | none | — |
| OpenCode | none | — |

Nothing is consented to on the user's behalf that they had not already chosen: the directory is the
workspace of a session their own account asked for, holding the repositories they named.

Codex's trust table is **appended** to `config.toml`, not written over it. The entrypoint builds that
file from scratch on every start and the MCP server tables are already in it, so a rewrite would
drop them. Appending also means the table header has to come last, which is why the call sits after
the MCP config is rendered — appending earlier would put `trust_level` inside the last MCP table.
The directory is escaped for a TOML basic string so a path containing a quote or backslash cannot
end the key early.

## The link handed to a person

`SessionInfo.Url` is built from `FrontendOrigin`, not from the request:

- Not from the request host, because the URL is handed to a user and a forwarded `Host` header would
  send them wherever the forwarder claimed to be.
- Not from `Mcp:PublicUrl`, although both name the same deployment. That value is the OAuth issuer
  and MCP resource identifier and only exists when the remote MCP endpoint is switched on, so an
  instance driving sessions over the REST API alone would get no URL at all. `FrontendOrigin` is the
  origin of the web app the link has to open, the chart renders it for every install, and the chat
  notifiers already build `/s/{id}` links from it.

Absent configuration yields `null` rather than a guess.

The stdio MCP server returns sessions through an allowlist, so `url` had to be named there
explicitly — a field the backend starts returning is dropped until it is listed, and without it a
caller would be left holding an id it could not turn into a link.

## Sharing the session from the same caller

Handing a link to one person is the common case; the next one is letting a colleague watch or
join. The web dialog could do that and the token API could not, so a script that created a
session still had to ask a human to open the dialog. The sharing operations are now on the token
surface and on both MCP servers — the reasoning, and what was deliberately left out, is in
`session-sharing-api.md`. All of it is Enterprise: without a licence every call answers `402`
(`license_required` over MCP).

| Operation | Token API (`Authorization: Bearer oah_…`) | MCP tool |
|---|---|---|
| Who it is shared with | `GET /api/remote/sessions/{id}/shares` | `session_shares {sessionId}` |
| Share with a user | `POST /api/remote/sessions/{id}/shares/users {recipient, role}` | `session_share {sessionId, recipient, role?}` |
| Revoke a user | `DELETE /api/remote/sessions/{id}/shares/users/{recipient}` | `session_unshare {sessionId, recipient}` |
| Mint a secret link | `POST /api/remote/sessions/{id}/shares/links {role, expiresAt?}` | `session_share_link {sessionId, role?, expiresAt?}` → `{url, linkId}` |
| Revoke a link | `DELETE /api/remote/sessions/{id}/shares/links/{linkId}` | — (use the API with the id from `session_shares`) |
| Shared with me | `GET /api/remote/sessions/shared` (also `GET /api/sessions/shared` in the app) | — |

`role` is `Viewer` (watch the terminal, read the transcript) or `Collaborator` (also type); it
defaults to Viewer. Outcomes: `404` for a session that is not the token owner's — the same answer
as for one that does not exist, so ids cannot be probed — and `400 {error, code: "unknown_recipient"}`
for a username that has never signed in to the instance. The MCP tools report the same three
things as `session_not_found`, `unknown_recipient` and `license_required`.

The link response's `url` is absolute, built from `FrontendOrigin` exactly like `SessionInfo.Url`
above, because the caller has no browser origin to resolve a path against. It is the only time the
token is returned; `session_shares` lists links by id and role and never repeats it.

## Where a runtime's MCP configuration lives

Each CLI reads its own, and all five locations are outside the workspace:

| Runtime | Central location | Written by |
|---|---|---|
| Claude | `mcpServers` in `~/.claude.json` (user scope) | `claude/mcp-config.mjs` |
| Codex | `[mcp_servers.*]` in `$CODEX_HOME/config.toml` | `codex/mcp-config.js` |
| Cursor | `$CURSOR_CONFIG_DIR/mcp.json` | `cursor/mcp-config.js` |
| OpenClaw | `mcp.servers` in `$OPENCLAW_CONFIG_PATH` | `openclaw/mcp-config.js` |
| OpenCode | `mcp` in `~/.config/opencode/opencode.json` | `opencode/user-config.js` |

The effective config used to be copied to `$AGENTHUB_WORKDIR/.mcp.json` as well, which was wrong
on both counts. With a single repository the working directory *is* the clone, so it left an
untracked file in a tree the agent is about to commit. And the file did nothing: measured against
Claude Code 2.1.283, a server declared in a project `.mcp.json` reports

```
probe: node -e 0 - ⏸ Pending approval (run `claude` to approve)
```

and is never connected to — exactly what an unattended session cannot provide. The same server in
the user scope is health-checked and connected immediately, from any working directory. Codex and
Cursor ignore `.mcp.json` outright; `cursor-agent mcp list` even names its own locations in the
error it prints when none is configured, and `codex mcp list` reports nothing until a
`config.toml` entry exists. The copy dated from the initial commit, when Claude was the only
runtime, and was carried into the shared entrypoint unexamined when the others were added.

The agent is still launched with `--mcp-config`, unchanged; the user scope is what anything *else*
running `claude` inside the session sees, where no flag is passed. A name present in both is not a
conflict — the CLI gets past configuration parsing to the auth check, while a malformed config
fails before it with "Invalid MCP configuration".

Managed server names are recorded under a private key rather than `mcpServers` being replaced
wholesale: `~/.claude.json` is restored from the session's own state tar, so a server dropped from
the config has to disappear instead of lingering from an earlier start — and a custom image's own
user-scoped servers must survive.

### OpenClaw, which had no MCP wiring at all

Its entrypoint configured nothing and its driver passes no config flag, so a session's MCP servers
simply did not exist for OpenClaw. `openclaw/mcp-config.js` now writes them into `mcp.servers`,
converting the AgentHub document the same way the Codex and Cursor converters do, including dropping
runtime-owned names so a user config cannot shadow a builtin with a server of its own.

Three things about OpenClaw forced decisions the other runtimes did not:

- **It clears the environment for an MCP child.** A probe child saw two variables, with neither
  `RUNTIME` nor `AGENTHUB_CALLBACK_TOKEN` among them — the same behaviour as Codex, and the reason
  every variable a builtin needs has to be stated in its entry.
- **Those variables are written as `${NAME}` references, not values.** OpenClaw interpolates them
  from its own environment (verified: a `${AGENTHUB_CALLBACK_TOKEN}` reference reached the child as
  the real token, a literal passed through unchanged). This matters because `~/.openclaw` is the
  state directory and is archived into the session's state tar and uploaded — a literal token in
  that file would be a credential leaving the pod. Only variables that are actually set are
  referenced, because OpenClaw reports an unresolvable one as `Missing env var "X"` on every command.
- **The managed marker sits on each server entry, not at the config root.** An unknown root key makes
  OpenClaw reject the whole file (`<root>: Invalid input` from `openclaw config validate`), while an
  unknown key inside a server entry validates cleanly. The bookkeeping is needed for the same reason
  as Claude's: the config returns from the state tar, so a withdrawn server has to disappear while a
  server the agent added itself with `openclaw mcp add` has to survive.

The image ships all four builtins (`browser/`, `sessions/`, `files/`, `network/`) since #439, and
all four are rendered — each still only when its flag is on and its module exists, because a custom
image may leave one out. Before that only files and network were shipped, so OpenClaw sessions had
no `agent_send`, no orchestration and no browser, unlike every other runtime but Cursor (no
browser). Documenting OpenClaw as the runtime without them was the alternative; it was rejected
because nothing in OpenClaw prevents it — the servers are plain stdio processes, and the pinned CLI
lists, probes and calls them like any other.

Two consequences of the cleared child environment surfaced while wiring them:

- **`agenthub_sessions` needs more than the callback pair.** Its client refuses to start without
  `AGENTHUB_SESSION_ID`, and registers the container tools only when `AGENTHUB_CONTAINERS_ENABLED`
  is `1`; `secret_request` reads `AGENTHUB_SECRETS_DIR` (falling back to `$HOME/.secrets`). All of
  these are listed as references in its entry.
- **The skill-library proxy is rebuilt, not converted.** The shared entrypoint replaces the hub's
  HTTP `skill-library` entry with `node <runtime>/skills/server.mjs` and no environment, which is
  enough where the CLI passes its environment on. Under OpenClaw the proxy started without a
  callback url or token and every library call failed, so `mcp-config.js` recognises exactly that
  entry and gives it the same `${NAME}` references as a builtin. A `skill-library` server of the
  user's own is converted unchanged.

### A builtin that is enabled but not in the image

The enabling flags (`AGENTHUB_BROWSER_ENABLED`, `AGENTHUB_SPAWN_MCP_ENABLED`, …) are instance-wide
and not gated per agent, while the images do not all ship all builtins. The shared entrypoint ran
`node "$RUNTIME/<builtin>/configure.mjs"` unconditionally, which for OpenClaw meant a missing module:
`node` exited `MODULE_NOT_FOUND`, and under `set -e` in a sourced script that killed the entrypoint
before the agent ever started. On an instance with the browser or the spawn MCP switched on, an
OpenClaw session could therefore not start at all.

`merge_builtin_mcp` now checks the module exists and logs a skip instead. Reproduced before the fix
and confirmed after it: with both flags on and an OpenClaw image layout, the entrypoint runs to the
end and configures the two builtins it does have.

Whether the OpenClaw image should ship `sessions/` and `browser/` was left open here and settled in
#439 (above): it does. `browser/` still depends on the browser-runtime sidecar like everywhere else.

## Which credentials the session gets

`POST /api/remote/sessions` takes `credentialId` (a stored provider login) and `gitPatIds` (which
stored git personal access tokens; omitted = all, `[]` = none) like the in-app create does, and
`GET /api/remote/credentials` lists what the token may choose from — a token-authenticated caller
cannot reach `GET /api/credentials/accounts`, which sits behind the interactive login. A personal
API token can itself be restricted to some accounts and PATs; a request outside that restriction is
a `403` whose body is a stable code (`credential_not_allowed`, `credential_required`,
`agent_not_allowed`, `api_keys_not_allowed`, `git_pat_not_allowed`). The rules, and why a resume is
not re-checked against the token, are in `docs/credential-scopes.md`.

### Switching the account of a running session

`PATCH /api/remote/sessions/{id}/credential {credentialId}` moves a running Subscription session
to another stored account, with the same rules and status codes as the in-app header dropdown
(`docs/provider-accounts.md`): 400 for an unknown account or an API-key session, 409 without a
live pod, 502 when the pod refused the file. A restricted token may only switch to an account it
is allowed to use (403 `credential_not_allowed`). `GET /api/remote/sessions/{id}/account` says
which account the session runs on, whether that account is at its usage limit, and which
alternatives exist — `accountFailover` (`auto`, the default, or `off`) on `POST` and `PATCH
/api/remote/sessions/{id}` decides whether the hub makes that switch on its own when a limit is
reported (`docs/account-limits.md`).

## Following a session without a websocket

`GET /api/remote/sessions/{id}/transcript` and the `session_transcript` MCP tool page the transcript
with an offset cursor. Re-fetching from zero on every poll would mean downloading a transcript that
grows into the megabytes to read the few lines that changed. The text is the provider's own
conversation rendered as role sections where the runtime records one, the cleaned terminal
scrollback otherwise — `docs/transcripts.md` says why and what that means for offsets.

Two decisions inside it are worth keeping in mind:

- **Phase is read before the text.** A session that finishes between the two reads is then reported
  as still running with its final output already included, so the caller polls once more and sees
  the terminal phase. The other order would report "finished" with output still missing, and a
  caller that acted on it would have acted on a truncated transcript.
- **`length` is always reported, and an out-of-range offset is clamped rather than rejected.** The
  session agent keeps only the last 1 MB of scrollback and re-uploads that whole window, so a
  session that talks past 1 MB loses text from the front and every offset behind it shifts. There is
  no cheap way to detect that; a poller that sees `length` go down knows its cursor no longer means
  what it did. Clamping keeps such a poller producing empty pages instead of 400s until it catches
  up.

`running` is reported alongside the text rather than left to the caller to infer from the phase
string, so a poller cannot loop forever on a phase name it does not recognise.

## Sessions that clean up after themselves

A caller that creates sessions by the dozen never comes back to delete them, so a create request
can carry a deadline: `autoDeleteAfterSeconds` (300 to 31 536 000) and `autoDeleteFrom` (`start`,
or `lastActivity`, the default). `SessionInfo` reports both plus the computed `expiresAt` and
`lastActivityAt`. With `lastActivity` a session is not deleted while its agent works, an approval waiting at the
hub included; with `start` it is ([session-expiry.md](session-expiry.md)). The deadline can be changed or switched off later with
`PATCH /api/remote/sessions/{id}` — `{ "autoDeleteAfterSeconds": 0 }` switches it off, `null` leaves
it alone — which takes only `title`, `description` and the two deadline fields: a token is for
driving sessions, and letting it rewrite the image, root mode or repositories of one would widen
what a leaked token can do far beyond what the feature needed.

The MCP tools take the deadline as text with a unit (`autoDeleteAfter: "12h"`), because a model
writes that and a wrong unit conversion is a session deleted twelve *minutes* later. What counts as
activity, why `updated_at` could not be used, and how the sweep is made safe across replicas is in
`docs/session-expiry.md`.

## The other direction: an autonomous run handed to a person

A caller that created an Autonomous session can later turn it into an Interactive one with
`POST /api/remote/sessions/{id}/convert {mode:"interactive", uiMode?, autoApprove?, resume?}` (the
same body as `POST /api/sessions/{id}/convert`, and the `session_convert` MCP tool). The session
resumes in the same conversation on Claude and Codex, and in a fresh one on Cursor and OpenClaw;
`401` without a token, `404` for a session the token's owner does not have, `409 {error}` while it
is still running or is not Autonomous, `400 {error}` for a UI mode the agent does not support.
`canConvertToInteractive` on the session says in advance whether the call will be accepted. The
reasoning, the per-runtime table and the two runtime corrections it needed are in
`docs/session-mode-conversion.md`.

## How these claims were verified

Against the pinned CLI versions, not from memory: Claude Code 2.1.283, Codex 0.157.1, Cursor Agent
2026.09.28, OpenClaw 2026.7.1-2.

- **Codex, end to end.** The module runs against the real CLI with a reproduced `config.toml`:
  `codex debug prompt-input` shows both the caller's prompt and the repository's own `AGENTS.md`, the
  MCP table survives the appended trust table, and an empty prompt removes the doc.
- **Claude.** `--append-system-prompt`, `--system-prompt` and the positional prompt confirmed from
  the CLI's own help.
- **Cursor and OpenClaw.** Confirmed from each CLI's shipped bundle — Cursor's rule loader and its
  `alwaysApply` handling, OpenClaw's `discoverAppendSystemPromptFile` and the
  `base + "\n\n" + append` assembly. Neither CLI offers an offline way to dump its assembled prompt,
  so these two are verified at source level rather than by observing a live session. Worth
  confirming against a running instance before relying on them.

Read-only project selection, MCP catalog, inbox history and Workspace conversation routes are
specified in [token-read-api.md](token-read-api.md), including paging and access decisions.
