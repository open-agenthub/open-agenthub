# Partial MCP configuration at startup

Codex, Cursor, OpenClaw and OpenCode translate the same stored MCP document into
different native formats. Each converter validates one server at a time.
An unsupported entry no longer prevents an unrelated tool from loading.
Malformed JSON or a malformed server map still fail validation because the
boundary between entries is then unclear.

## What survives conversion

The stored document stays unchanged. Existing transport checks, credential
references, tool filters and reserved names still apply. Argument lists
preserve order and duplicates because a command can take the same flag
several times. A disabled entry is silent. An automatic approval list
(including an empty one) produces a notice and grants no permissions.
Session policy continues to decide which actions require approval.

## What stands beside the servers (#1111)

Editors write more into the same file, `inputs` for one. That used to stop
the start: such settings concern the whole session. Now one step before all
converters passes on nothing but the servers, for every agent, and names the
rest once. Whatever a key is called, it has no effect, so a pasted file cannot
widen what the session may do. A list of harmless keys was rejected; it would
have to follow every editor and every agent.

A server with `${input:...}` in it is left out and reported. An editor asks the
person for that value; here the server would receive these characters as its
token.

## Reporting the result

The converter records up to 50 names (64 characters each) with fixed
reason codes. Field values and exception messages are excluded. The same
report supplies the agent instructions and a bounded callback to the hub.
The owner sees it under Session problems. Delivery is best effort, so a
hub outage cannot prevent startup. The pod log still names the entry.

The callback uses the same launch or scheduled run identity as the model
report. Starting a new launch clears the previous notices. An older image
sends no report. A report describes conversion at startup and says nothing
about later network failures or tool availability.

Names are a step of their own before all converters: docs/mcp-server-names.md.

## Alternatives considered

Rejecting all entries gave one optional tool control over session startup.
Silently omitting the entry left both the owner and the agent guessing.
Validating only when saving would miss existing settings and would require
the hub to predict which formats a particular runtime image accepts.
Rewriting stored documents would also remove fields another agent understands.
