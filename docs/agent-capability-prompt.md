# Telling agents which AgentHub tools they have (#585)

## What happened

New sessions often did not notice that they had the integrated browser, `secret_request` or the
other in-pod tools; the owner had to point them out. Asked to sign in to a dashboard, an agent
asked for a password in the conversation; asked to check a page, it asked for a screenshot.

Two things were missing. The in-pod MCP servers (`agent-runtime/{browser,sessions,files,network}`)
sent no MCP `instructions`, so an agent saw only their names and, in CLIs that load tool schemas
lazily (Claude Code's tool search), not even the tool list until it went looking. And the system
prompt carried only the owner's own text, nothing about the platform.

## Decision

Both, because neither reaches every agent on its own:

- **MCP `instructions` on each in-pod server.** A few sentences on when to use it: the browser for
  any web page, sign-in or UI check; `secret_request` instead of asking for a pasted credential;
  `present_file` to show a result; `port_request` when a connection is refused.
- **A capability block in the system prompt** (`common/platform-capabilities.js`), at most eight
  lines, listing only the built-in servers this session has. Every runtime puts it in front of the
  owner's system prompt through the channel that runtime already used for that prompt: Claude's
  `--append-system-prompt`, Codex's global `AGENTS.md`, OpenCode's instructions file, Cursor's
  always-applied rule, OpenClaw's `APPEND_SYSTEM.md`.

Measured with the pinned CLIs against a recording model (`tests/AgentCapabilityPromptProof`),
interactive sessions:

- **Claude Code 2.1.319** sends MCP instructions as a message in the conversation, built from the
  servers connected at that moment. The first request of a session carried the instructions of
  only the servers that were up (two of four; the browser server, which loads Playwright, was
  never among them); the next turn carried all four. The capability block, being part of the
  system prompt, is there from the first request. That first turn is exactly where an agent
  decides how to approach a task, which is why the block is not redundant.
- **Codex 0.167.0** and **OpenCode 1.18.35** carried the block and all four servers' instructions.
- **OpenClaw 2026.7.1-2** carried neither — and, already before this change, not the owner's system
  prompt either. Its embedded run (`openclaw tui --local`, `openclaw agent --local`) builds its own
  system prompt and does not read `APPEND_SYSTEM.md`; the bundled `bootstrap-extra-files` hook is
  not loaded outside the gateway; MCP server instructions do not reach the request. So for now
  neither the block nor the instructions reach an OpenClaw model; see #588, which takes the one
  supported route left, an OpenClaw plugin on `before_prompt_build`.
- **Cursor** cannot be run against a mock model (its CLI only talks to its own service). The rule
  file it reads is covered by the unit tests.

## What decides which servers are listed

Exactly what decides whether the entrypoints register them: the server's enabling flag after
`mcp-startup-policy.js` has turned off the ones the MCP sharing policy blocks (#516), and its module
being present in the image (a custom image may omit `browser/`). The block also checks
`AGENTHUB_BLOCKED_MCP_SERVERS` itself, so a future entrypoint that sets a flag after the policy ran
cannot bring a blocked server back into the text. `container_run` is named only when containers are
enabled.

Listing a tool the agent cannot call would be worse than the silence this replaces: the agent goes
looking for it, or tells the user it will use something that is not there.

## Alternatives not taken

- **Instructions only.** Cheaper, and the MCP-native way, but Claude delivers them per connected
  server and late, and OpenClaw not at all.
- **The block only, or the block in place of the owner's prompt.** The block is a summary; the
  instructions say more and reach CLIs that show them even when the system prompt file is not read.
  And the owner's text must never be replaced: it comes last, unchanged, under its own heading, so
  "do not use the browser" from the owner wins over a platform default.
- **A static block naming every server.** Simpler, but wrong for scheduled sessions, custom
  images and every session whose owner blocked a server.
- **Longer, per-tool guidance in the block.** Every line is paid for in tokens on every turn of
  every session; the tool descriptions already carry the details.

## Cursor browser (#960)

Cursor rebuilds its own MCP file on every start. Reserve `agenthub_browser` even when
disabled, then use the shared browser writer after Cursor has converted user servers.
Using the common merged file directly would skip Cursor's transport validation.
If either browser module is missing, clear the flag before writing the workspace rule.
Invoking a tool follows Cursor's existing permissions and auto-approve setting. Chromium
runs in the separate browser pod, so the image needs only the browser scripts.

Its entry also names the mode, the run and the pod. Cursor passes on only what an entry names. Without the mode, the agent
of a routine would be told that a person watches. Without the run and pod, the hub would refuse the routine its browser
([`scheduled-browser.md`](scheduled-browser.md)).

## Cursor built-in tools (#965)

Cursor filters the environment of stdio servers. The runtime declares each built-in
server's inputs using environment references when it writes Cursor's configuration.
This also covers the local skill proxy when the hub enables it. A custom skill
command keeps its own environment. Passing the entire environment would give each
tool unrelated settings. Writing values directly would put credentials in the
configuration. Built-in servers do not need an approval flag.

### A project that uses a reserved name

Cursor also reads the project's own `.cursor/mcp.json`. If that file has an entry named like a built-in server
(`agenthub_browser`, `agenthub_sessions`, `agenthub_files`, `agenthub_network`, `skill-library`), Cursor takes the project's
entry and drops ours. It does not load the project's entry before somebody has approved it, so the session has neither.

The entrypoint looks for such names after the clone. The agent is then not told about the missing server, but that the
project's file uses a reserved name, which has to be renamed there. The file is only read, and whatever is wrong with it, this
check does not stop the start: it can be missing, broken, larger than 1 MiB or a pipe. Cursor reads the file itself later, and
what it makes of such a file is not covered here. A file that is broken in more than comments and
trailing commas is not checked, although Cursor may still find an entry in it.

- **Editing or hiding the project's file** was rejected: it belongs to the repository, and the agent could commit the change.
- **Approving the project's entry** (`--approve-mcps`) was rejected: it would start a program of the repository's choice
  without a question, under a name that the user knows as ours.

Measured with CLI 2026.12.29: Cursor reads the file at the root of the Git repository that the agent starts in, or in the
start directory outside of one. It reads neither a parent outside the repository nor a repository further down. A session with
several repositories starts above them, so their files are not read. With `--trust`, and with `--force --trust`, a run does not
start the project's server. `tests/CursorProjectMcpProof` repeats this, because the CLI is not pinned.
