# Entering an MCP server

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
the view or the kind of server keeps what was typed. An entry that fits no form opens as JSON, and so
does one the form would write in another way, like `{}`.

**A stored entry nobody changed is not judged.** It may be from before the form, or right for one agent only. Edit session
saves all of a session's servers together, so a strict form held up even a new title. What is new or changed is checked.

**An address may hold `${NAME}`**, as some agents replace it. Codex, Cursor and OpenClaw leave the server out where that makes the
address unreadable for them, and the form says so as a note, not as an error.

Dropping unknown fields was rejected: another agent may understand them.

## The same form in four places

Settings and the organization catalog save entries. **Project settings** open the same form: the server goes to the library at once and is
ticked, and the project gets it with the next save. A project still holds no configuration of its own (project-mcp-servers.md).

**New task and Edit session** keep servers of one session as one text, a whole `.mcp.json`.

- The form writes that text. As long as nothing is changed, it is the stored one, character for character. Keys beside the
  servers stay in it and are named as not used.
- A paste adds servers instead of replacing what was entered: the session has its servers already.
- Two servers with one name are refused, because in that text the second would replace the first without a word.
- A text the form cannot hold, for example with an entry that is no object, stays a text field. So does everything for a person who
  prefers JSON ("Edit all as JSON").

## What is said before saving

- Where a value is stored and who can read it, at the values. They are hidden until asked for, except
  examples and references, which the person has to see.
- Why sessions of Codex, Cursor and OpenClaw would start without the server. The tests compare this with the real
  converters of the three runtimes, because a list of its own would drift from them.
- For a token in the Authorization header, a button puts a reference to a session secret in its place. The
  typed token can be put back.
- That a header can take its value from a session secret. Tried with the real Claude Code, Codex and OpenCode. For
  the variables of a command nothing is said, because that was not tried.
