# Names of MCP servers

People name a server "docs.example". Every agent's CLI accepts that, and our own converters left the
server out, because they only took letters, digits, "-" and "_". For OpenCode only the pod log said so.

## One step for all agents

`common/mcp-names.js` runs once at the start, before the built-in servers are added and before any
converter. It replaces every character other than letters, digits, "-" and "_" by "_". Each agent
then gets a name that it does not have to change, so a tool is called the same in all of them.

- **Two servers that end up with one name:** the second gets a free name of ours (`docs_example_2`).
  A name that needed no translation is never the one that changes. The session page, the agent's
  instructions and the pod log name both servers. Without this, Claude Code and OpenCode load only
  one of the two and say nothing.
- **Built-in servers** keep their names. "agenthub.files" becomes `agenthub_files_2`.
- **Claude Code** translates by itself and lists the configured name, so its servers are only renamed
  when two would be the same.

## Rules go by the configured name

What the owner wrote in Settings is what the hub compares, so the hooks of Claude Code, Codex and
OpenCode send the configured name of a renamed server. A rule or a block for "docs.example" holds
although the session calls it `docs_example_2`. An allow rule for `docs_example` does not reach it. A
block does: blocks ignore the spelling, so one for either of the two servers holds for both.
Cursor and the allow list of Claude Code match inside the CLI; there the rule is translated at the
start, for servers the session has.

The names travel in the environment variable `AGENTHUB_MCP_NAMES`, not in a file: the hooks read it on
every call, and the agent could change a file in between.

## New names

Settings accepts letters, digits, ".", "-" and "_" for a new name, and warns when another server has
the same name in a session. It does not refuse that, because the two may never meet in one session.
**A saved name is not checked again** unless it is changed. Names with a slash or other letters exist,
and editing a description must not fail because of a rule that came later.

## Alternatives considered

- **Only a better message.** All agents can use the server; the limit was ours.
- **The configured name for every CLI.** They write it in different ways (OpenClaw makes `docs-example`
  of it), and each rule would need to know all of them.
- **Translating in the hub.** Settings would show a name nobody typed, and a session's pasted
  configuration would still need the step at the start.
- **Refusing the dot.** Existing servers have it.

Measured with Claude Code 2.1.358, Codex 0.180.0, OpenCode 1.18.35, OpenClaw 2026.7.1-2 and Cursor
2026.12.29. What Cursor's model sees needs an account and was not measured.
