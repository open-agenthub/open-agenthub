# Entering an MCP server in Settings

Settings asked for the JSON of one entry. What a server's instructions give you is a whole
configuration, often with text around it, so the first try ended in an error message (#1001).

## A paste is only read

The browser reads the text. Nothing is fetched or started, and nothing is saved before the person
saves. A connection test was rejected: the hub would call an address that somebody else wrote, from
inside the cluster, and a command could only be tested by running it.

- At most 64,000 characters are read.
- Several servers become several entries, each with its own tick. They are saved one after the other, and a
  saved one leaves the list, so that a second try after an error does not store it twice.
- What is not used is named, `inputs` for one. Sessions leave it out as well (mcp-runtime-entries.md).
- Text like `YOUR_KEY` or `<token>` is listed as still to be filled in. It does not stop the save:
  a person may want to finish later, and nobody can tell an example from a strange value for certain. The list of
  servers goes on showing it, so that nobody wonders later why the server fails.
- Once something is entered, a paste asks before it replaces it.

It reacts to the `input` event of a paste. At the `paste` event the text is not in the field yet.

## Form and JSON are one draft

The form has fields for the address or the command, and for headers or variables. Everything else in an entry is kept
and named, and can be changed as JSON. An entry that was only looked at is sent back as the text it was. Changing
the view or the kind of server keeps what was typed. An entry that fits no form opens as JSON.

Dropping unknown fields was rejected: another agent may understand them.

## What is said before saving

- Where a value is stored and who can read it, at the values. They are hidden until asked for, except
  examples and references, which the person has to see.
- Why sessions of Codex, Cursor and OpenClaw would start without the server. The tests compare this with the real
  converters of the three runtimes, because a list of its own would drift from them.
- For a token in the Authorization header, a button puts a reference to a session secret in its place. The
  typed token can be put back.
- That a header can take its value from a session secret. Tried with the real Claude Code, Codex and OpenCode. For
  the variables of a command nothing is said, because that was not tried.
