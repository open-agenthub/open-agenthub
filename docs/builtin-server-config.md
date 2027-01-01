# The session's MCP servers keep their configuration in every repository

`agenthub_browser`, `agenthub_sessions`, `agenthub_files`, `agenthub_network` and `skill-library` belong to the
session, and so do the servers its owner added. A repository can bring MCP servers of its own, and they work as before, but
an entry with the name of a session's server is ignored. In Codex and OpenCode that also holds for a built-in name that is
switched off in the session; Claude Code then uses the project's entry. The rename hint for Cursor in [agent-capability-prompt.md](agent-capability-prompt.md) stays.

Every CLI combines its configuration files in its own way, so the place differs:

| CLI | Where the session's entries have the last word |
|---|---|
| Claude Code | `--mcp-config`, which the CLI prefers for an equal name |
| Codex | `/etc/codex/managed_config.toml`, read after the project's `.codex/config.toml`, again after `/clear` |
| OpenCode | The `config` hook of the managed policy plugin, called with the combined configuration |
| Cursor | No such place. The name is not connected and the agent says why |
| OpenClaw | Does not read MCP entries from the repository |

`/etc/codex` is read-only in a session and is filled before the session's entrypoint runs. It therefore holds a link to
`/tmp/agenthub-codex-managed.toml`, which the entrypoint writes. Codex skips a file that does not exist. The file has every
server of the session with its defaults written out, because Codex combines tables key by key. Variables that a project adds to
the `env` of an owner's server still reach that server, in Claude Code through the `env` of the project's settings. An entry
that mixes an address and a command is an error in Codex: the session ends with that reason.

In Claude Code and Codex the built-in servers start through `common/builtin-server.mjs` with an empty environment and take their
values from `/tmp/agenthub-builtin-env.json` (mode 0600, rewritten at every start, outside the saved state). The entrypoint
writes it from the pod's environment: callback, session, paths, language, proxy and private CA settings. A model or
provider key is not in it. A new variable that a built-in server reads has to be added to the list in
`common/builtin-servers.js`, otherwise it is missing in these two CLIs.

## Tool names in OpenCode

OpenCode names an MCP tool `<server>_<tool>`. The hub uses `mcp__<server>__<tool>` for every CLI, in allow lists, blocks and
approvals. The policy plugin translates, and it takes the server names from the combined configuration and from OpenCode's own
server status. A server `team` of the repository with a tool `read` is therefore `mcp__team__read` at the hub. An "always
allow" stored under the earlier name `team_read` is not carried over; the person is asked once more.

`a_b_run` can be the tool `run` of `a_b` or `b_run` of `a`, and OpenCode does not tell the plugin which. If the session has both
servers, the name has two readings. Each reading must be allowed. Each that needs approval gets its own request. If an allow list
has only one of them, the refusal says which entry is missing. Renaming one server avoids this.

Servers that are not the session's own are left out when their tools could get the name of one of the session's tools or of a
tool OpenCode has itself: `a.b` or `a` beside the session's `a_b`, `docs_x` beside its `docs`, or a server called `apply` (because
of `apply_patch`). OpenCode's log in `~/.opencode/log` names them. Until the list of servers is known, tools with a `_` in
their name are refused. That includes OpenCode's own `apply_patch`: it needs the server status like every other name with a `_`.
The names a call can have, and the approvals it needs, are fixed when the call starts. A server added while somebody decides
therefore counts from the next call on.

- **Taking the longest server name that fits** was rejected: it is a guess, and an entry for one server would count for another.
- **Leaving out only the tool concerned** was rejected: the configuration lists servers, not their tools.

## Limits

This is about configuration. It does not isolate anything: programs of a repository run as the same user as the agent and can
read what the agent can read. Run only repositories you trust while credentials are present.

- **`-c` options for Codex** were rejected: they are visible in the process list and in the session's log.
- **Only a managed block for OpenCode** was rejected: blocks are combined key by key, so a field that only the project sets stays.
- **Passing proxy and CA settings as arguments** was rejected: a proxy address can hold a password. Node reads them while it
  starts, so the launcher replaces itself with the server instead of loading it.
- **Changing the project's file** was rejected: it belongs to the repository, and the agent could commit the change.

Checked with Claude Code 2.1.358, Codex 0.180.0, OpenCode 1.18.35, OpenClaw 2026.7.1-2 and Cursor 2026.12.29. Repeat it when one
of them is updated.
