# What an OpenClaw session may do

OpenClaw reads what it may do from files in its state folder. `agent-runtime/openclaw/session-rules.js` writes them from the settings of the
session before every start of the CLI, asks OpenClaw what is in effect, and does not start it if the answer is another one.
`session-context/gate.mjs` looks at every tool call while it runs.

With auto-approve nothing is limited. Without it:

- Only commands on the list of the session run, without variables of their own (an empty `env` passes).
- The agent's file tools write in the project, in its own notes, in skills, and for temporary files in `/tmp/work` and `~/tmp/work`. Only the
  main agent may use a relative path; a sub-agent names the full one. The folder a sub-agent works in (`cwd`) is checked in the same way.
- Plugins, hooks and settings of the person that can start something are set aside. They are back with auto-approve.
- MCP servers of the person start in an empty folder, not in the project. Their arguments need full paths; the terminal names a server with another one.
- Models that run in another agent's CLI (`claude-cli`, `google-gemini-cli`) are not available, because that agent does not know the list.

## Limits

- An allowed command may do everything that program can do. Whoever lists `git` also allows the programs that git starts from a repository's settings.
  The same counts for `python3` and `npm`, which run the code of a project.
- `npx` on the list does not help: OpenClaw looks at the program that `npx` or `npm exec` would start, and that one has to be on the list. A
  script of `package.json` (`npm run ...`) works with `npm` listed.
- A listed name that is a link (`npm`, `python3`) allows the file it leads to. If another name that is not on the list leads there too, it
  stays refused and the terminal names the file, as with `awk` and `gcc` on Debian: one file can be many programs (busybox). The same name
  with another version (`python`, `python3`, `python3.11`) is not another name. Whoever lists that file
  itself (`/usr/bin/mawk`) allows all its names.
- An MCP server or a listed program whose own file lies in the project can be changed by the agent, with a full path or not. Keep such
  programs outside the project.
- A configuration with comments (JSON5) is kept but not used.

## The person's configuration

While a session is limited, `openclaw.json` has only the harmless part. The whole one is in `openclaw.agenthub-full.json`, and
`openclaw.agenthub-limited.json` is exactly what was written. What differs from that was changed by somebody, and goes into the whole one.
Servers, the plugin and the rules of AgentHub are in neither comparison: every start writes them from the settings of today.

A file that cannot be read is no change. It is kept as `openclaw.json.unreadable`. If a later value takes the place of one that was not
shown, the older configuration is kept with the ending `.replaced`. The terminal names both.

## Rejected

- **Working out the limited part again to compare with it.** After a change of MCP servers or a hand-over it is another one, and old servers came back.
- **Taking a file that cannot be read for an empty one.** Then everything in it counts as deleted.
- **A list of names a plugin may have.** A plugin in the state folder can take the name of a built-in one.
