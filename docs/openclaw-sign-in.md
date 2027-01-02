# Sign-in of OpenClaw

The hub keeps a subscription sign-in as one JSON file. OpenClaw keeps it in databases of its own, and since 2026.11 it refuses one that it has not
made itself. `openclaw/sign-in.js` goes between the two. Measured with OpenClaw 2026.12.21.

| Place in `~/.openclaw` | What is in it |
|---|---|
| `state/openclaw.sqlite` | The sign-ins, also a renewed one and one saved for a single agent |
| `client/credentials.sqlite` | Remembers the database above. Next to another one OpenClaw does not work |
| `agents/<id>/agent/openclaw-agent.sqlite` | The conversations |
| `agents/<id>/agent/auth-profiles.json` | Only read by `openclaw doctor --fix`, which keeps it under another name, in plain text |

## In

`openclaw/sign-in.sh` runs in the session's terminal before OpenClaw, and only when a sign-in is waiting: at the start of a pod and after a change of
the account. It removes `state` and `client`, lets `doctor --fix` import the file, and deletes every copy, also when the import fails. Then it chooses
the default model for the provider. This takes up to half a minute and says so. A restart of the CLI does not repeat it.

- **Both folders go**, because OpenClaw never replaces a sign-in it has, and the account before would stay.
- **The import has a configuration of its own**, without the Codex plugin. For an OpenAI sign-in, doctor would otherwise download that
  plugin. Without access to the registry that took 70 seconds.
- **An account OpenClaw does not take** does not stop the others. The session says how many, without names, and the hub keeps it.
- **Doctor can renew a sign-in itself** while it imports it. What it has afterwards is therefore compared with what it was given.
- **Doctor has three minutes.** Then it is ended together with everything it has started, so that nothing writes into the next try.
- **If it fails**, OpenClaw does not start, the session says why, and the sign-in waits for the next try. The hub's copy is not touched.

An API key goes in by standard input, `openclaw models auth paste-api-key`.

## Out

`auth-watcher.js` copies a renewed sign-in into the JSON file and sends it to the hub. It reads one row, read-only, and checks the table first. If the
place has changed, the session's log says so, and the hub keeps the sign-in it has. No sign-in at all never replaces one. No message quotes what it
read: `JSON.parse` does that in its errors, and here it would be a token.

A provider can spend the old token when it renews one. A renewed one must therefore not be lost:

- **When a pod stops**, the server lets the watcher look once more.
- **When a container ends without a word**, for example out of memory, the next start in the same pod reads what is left in OpenClaw's database before it
  removes it. The sign-in that is valid longer counts, but only if it comes from the very file that the hub has. The session remembers the hashes of
  what it was given and has sent. *Rejected: comparing the id of the account*, because `openai:default` can be two different accounts. After a change the
  old one would come back and replace the new one in the hub. Lost with the pod itself is only what was renewed in the last 30 seconds.

## What else goes with the two folders

They also hold OpenClaw's planned jobs, paired devices and chat channels, data of plugins, sign-ins of its own to MCP servers, and its list of questions
already approved. Most of this needs OpenClaw's gateway, which AgentHub does not start; after conversations in a session these tables were empty. Somebody who
starts a gateway in a session loses these at a pause and at a change of the account. Up to 2026.7 `state/` was saved. AgentHub's own list of
approved commands and its MCP servers are not in there; every start writes them anew.

## Rejected

- **Writing into OpenClaw's tables**, as up to 2026.7. The database is then refused ("uses schema version 0").
- **Only the commands.** There is none that takes or gives a whole subscription sign-in.
- **Importing in the entrypoint**: the person would look at an empty terminal for that time. **Or while the account is changed**: the
  hub waits for that answer, and OpenClaw still runs.
