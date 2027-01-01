# Names of MCP servers

People name a server "docs.example". Every agent's CLI accepts that, and our own converters left the
server out, because they only took letters, digits, "-" and "_". For OpenCode only the pod log said so.

## One step for all agents

`common/mcp-names.js` runs once at the start, before the built-in servers are added and before any
converter. It replaces everything other than letters, digits and "-" by a single "_", never at the start or
end, and cuts a translated name after 64 characters. Each agent then gets a name that it does not have to
change.

**A tool's name leads to one server.** Rules decide by it. With "a..b" as "a__b", its tool "ping" and the tool
"b__ping" of a server "a" would be the same name to every rule. So a session's name never contains "__". The
tests check this with 20,000 generated sets of servers, in the spellings of Claude Code, Codex and OpenCode.

- **Two servers that end up with one name:** the second gets a free name of ours (`docs_example-2`). Not
  `docs_example_2`: OpenCode joins server and tool with "_", so its tool "ping" could be "2_ping" of the other.
  A name that needed no translation is never the one that changes. The session page, the agent's
  instructions and the pod log name both servers. Without this, Claude Code and OpenCode load only
  one of the two and say nothing.
- **Codex writes "-" as "_".** There "x-y" and "x_y" are one name too, and "x-y" becomes `x-y-2`, which Codex shows
  as `x_y_2`. Without this Codex would add a hash to both, and allow rules would match neither. The other agents tell
  the two apart and keep them.
- **Built-in servers** keep their names. "agenthub.files" becomes `agenthub_files-2`.
- **Claude Code** translates by itself and lists the configured name. A server keeps its name there as long as
  Claude's translation is the same as ours and nobody else has it. Its hooks then report the translated name,
  `mcp__docs_example__…`, as they always have, and existing rules say that. This is the one case in which the hub
  does not hear the configured name.

## Rules go by the configured name

What the owner wrote in Settings is what the hub compares, so the hooks of Claude Code, Codex and
OpenCode send the configured name of a renamed server. A rule or a block for "docs.example" holds
although the session calls it `docs_example-2`. An allow rule for `docs_example` does not reach it. A
block does: blocks ignore the spelling, so one for either of the two servers holds for both.
Cursor and the allow list of Claude Code match inside the CLI; there the rule is translated at the
start, in both spellings (`mcp__server__tool` and `server:tool`), for servers the session has. A rule that
says a name we gave to another server is left out: it was written for a server that is not there.

The names travel in the environment variable `AGENTHUB_MCP_NAMES`, the same way as the other values of the hooks,
so a repository's settings cannot change them.

## New names

Settings accepts letters, digits, ".", "-" and "_" for a new name, and warns when another server has
the same name in a session. It does not refuse that, because the two may never meet in one session. It does not warn about "x-y" beside
"x_y", which only Codex takes for one name; such a session says so at its start.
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
