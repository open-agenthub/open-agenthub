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
the default model for the provider. This takes about ten seconds and says so. A restart in the same pod does not repeat it.

- **Both folders go**, because OpenClaw never replaces a sign-in it has, and the account before would stay.
- **The import has a configuration of its own**, without the Codex plugin. For an OpenAI sign-in, doctor would otherwise download that
  plugin. Without access to the registry that took 70 seconds.
- **If it fails**, OpenClaw does not start, the session says why, and the sign-in waits for the next try. The hub's copy is not touched.

An API key goes in by standard input, `openclaw models auth paste-api-key`.

## Out

`auth-watcher.js` copies a renewed sign-in into the JSON file and sends it to the hub. It reads one row, read-only, and checks the table first. If the
place has changed, the session's log says so, and the hub keeps the sign-in it has. No sign-in at all never replaces one.

## Rejected

- **Writing into OpenClaw's tables**, as up to 2026.7. The database is then refused ("uses schema version 0").
- **Only the commands.** There is none that takes or gives a whole subscription sign-in.
- **Importing in the entrypoint**: the person would look at an empty terminal for that time. **Or while the account is changed**: the
  hub waits for that answer, and OpenClaw still runs.
