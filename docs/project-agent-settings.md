# A repository's own agent settings: used or left out

A repository can bring settings for the agent: MCP servers, hooks, plugins, skills. With `AGENTHUB_PROJECT_SETTINGS=0` a session
starts without them. Anything else, also no value, means they are used as before, so a session from before this
setting does not change.

There is one list for every agent, at any depth, as a file, a folder or a link:

- Left out: `.claude`, `.codex`, `.cursor`, `.opencode`, `.openclaw`, `.agents`, `.grok`, `.mcp.json`, `opencode.json(c)`, `tui.json(c)`.
  This includes skills, commands and agent definitions.
- Kept: `AGENTS.md` and `CLAUDE.md` in every folder, also those in `.claude`, and the rules in `.claude/rules` and `.cursor/rules`.
  `.codex/rules` is left out: it allows or forbids commands.

OpenClaw loads none of these files. Variables of a `.env` file in the start folder still reach its commands. That Cursor also reads
the hooks in `.claude/settings.json` is from its documentation and was not measured.

Also when they are used, a repository does not choose where a session's model requests go. That is decided by the instance and
by the person: their sign-in or key, or the endpoint they chose (`claude/provider-address.js`, `opencode/repository-config.mjs`).
For OpenCode this means that the repository's `provider` block is left out, and with it a model that only exists there. The start
log names them. Setting the right address instead was the alternative; it differs for each of OpenCode's providers. Who needs a
provider of their own chooses a custom endpoint. That also applies to providers from an organisation's remote OpenCode configuration:
the plugin cannot tell them from the repository's, so they are left out as well. OpenCode entries with an address (remote MCP servers, instructions, skills) are left
out when they contain a credential of the session itself; a person's own secrets can be used there as before.

Somebody who works on such a file, for example on a skill of the repository, or a build that calls a script in `.claude`, needs
the settings allowed.

## How

`common/project-settings.js` runs at every start, before anything reads the repository. It uses `git sparse-checkout`: the files
stay in the repository and in its index, and Git does not write them into the folder. They stay away after a pull, a branch
switch, a reset, a stash and in a new worktree. `git status` is clean and a commit keeps them. If it fails, the session does
not start, because it would otherwise start with the settings. The session list shows the reason and what to do.
That also holds for a repository that Git refuses, for example because of its owner or a damaged configuration: a CLI reads the
files without Git. At the end the script looks at the folder itself. A later start that has nothing to change does not touch
the index, so a lock that a killed pod left behind does not stop it. AgentHub does not delete such a lock.

The check before a change of the provider refuses files that Git keeps out of the folder, because they can hide work. It accepts
the ones left out here as long as they are really missing.

A repository that already uses sparse-checkout keeps its selection, and gets its own settings back, the file as it was, when the
agent settings are allowed again. An instruction file that a pull adds there is not in the folder until then.

A settings file that somebody deleted without committing it stays deleted in `git status`, now and after allowing. Git would
otherwise take the deletion for its own and bring the file back.
The state before is kept in `.git/agenthub-sparse-checkout.json`.

The agent is told which files are missing. Otherwise it takes them for deleted, and `git add` refuses a file outside the
selection with a message about "sparse-checkout".

## The choice

One box where the repository is chosen: New task, Edit, a routine, a webhook. Before somebody decides it is on for a repository of
the person's connected Git account, also when its address was pasted, and off for any other address and for a new webhook, where
somebody else's event starts the session. What a person chose is the next default for that repository. Only the page remembers it.

The field `repositorySettings` in the API and the MCP server may be missing. That means used, as before, so that no automation
changes silently, unless the administrator has chosen otherwise. A change applies at the next start; the restart for changed resources applies it too.

The session's menu lists what was left out. That is what the person chose, so it has no warning sign. Settings that stay because of
local changes, and a session that did not confirm the choice, are among its problems. From there the owner can use the settings after all, also when the session could not start without them.

- **Asking at every start** was rejected: people learn to click yes, and a routine has nobody to ask.
- **Push rights as the default** were left for later: AgentHub does not ask the Git provider for them today.

### The administrator's default

An administrator sets on the page "Session defaults" what happens when nobody chooses, for both editions:

- **On for connected accounts** (`AsToday`): what is described above.
- **Off unless chosen** (`OffUnlessChosen`): left out, also for a repository of a connected account and for a request without the field. The answer then has
  `repositorySettings: false` and the reason.

It is only a default. A value in the request and what the person chose for the repository before come first. It applies to what is created
from then on. Existing sessions, routines and webhooks keep what they do, also those without a stored value, and a copy does what its
source does. A child session follows the rule below and never this default alone. The first repository that is added to a session without one counts as new.

The page asks for the default and the person's choices when a repository is picked and again when it sends. When there is no answer within
three seconds, it leaves the settings out, whatever it read before, unless the person ticked the box in this dialog.

- **"Never"**, which nobody can change, waits until somebody needs it. It would have to reach every existing routine, and it would still be no
  isolation, although the name sounds like it. The design is in issue #1028. The value is stored by name, so that one can be added, and a version that
  does not know a name leaves the settings out.
- **"Always on"** was rejected: it takes a protection away from people.
- **A Helm value** was left out: two places need a rule for which one wins.

### A session that another one started

The agent names the repository of such a session, so its word is not enough to bring that repository's settings in:

- The parent leaves them out: so does the child.
- A repository that the parent has as well, in any spelling of its address: the parent's value.
- Any other repository: only if the owner chose "use them" for it before. With several repositories this holds for each one.

Otherwise the child starts without them, and the answer to `session_create` says why, so that the agent can tell its owner instead of
guessing. The owner can use them from the child's page as for any other session, and that is remembered for the repository.

- **Counting a connected Git account** was rejected here. The agent names the account itself, and the same host has the repositories of strangers.
- **Refusing to start the child** was rejected: most tasks need only `AGENTS.md` and `CLAUDE.md`, which are always read.

## The answer of the runtime

A session that is to run without the settings reports at its start what it did: the files left out, files that stay, or that there
was nothing. No answer, or a report that cannot be read, means that the repository's settings may be in use: the runtime can be too old to know
the setting, or the answer did not reach the hub. The
hub cannot see that before the start. A custom image is not such a case: every new pod copies the hub's runtime into it.

A routine keeps the runtime that its schedule was written with. Leaving the settings out therefore also moves it to the current
one. A custom image stays, and only the runtime that is copied into it changes.

## Limits

- A plugin of the repository becomes part of OpenCode. It runs in the same process as the plugin that asks the hub, can load before it, and
  can also answer approvals. A check in that process cannot prevent this. Who does not want it leaves the settings out.
- What the repository allows for Cursor never counts, also when its settings are used: [cursor-permissions.md](cursor-permissions.md).
- It is not isolation. The agent reads and runs the repository's code and can undo this with one command.
- A settings file that the agent or a person writes into the folder during the session is used like any other. At the next start the
  note to the agent names it.
- A hidden file with local changes stays in place, and Git writes a hidden file when a merge has a conflict in it. Nothing is
  overwritten. The log and the note to the agent name the file, and it is left out again at the first start without changes.
- A settings file that was deleted without committing it at a start: if the deletion is committed in the session and somebody then
  switches to a branch that still has the file, it is in the folder until the next start.
- Submodules, and repositories that are cloned later by hand.

## Rejected

- **A list per agent.** After a change of the provider, files that were harmless for the first agent would be settings for the next.
- **The CLIs' own switches.** Claude Code's `--setting-sources user` also drops an `AGENTS.md` that stands alone. Codex without trust
  asks a question in the terminal and then drops `AGENTS.md`. OpenCode's `OPENCODE_DISABLE_PROJECT_CONFIG` is not complete for this purpose.
  Cursor has none that we found.
- **Deleting or editing the files.** The agent could commit that.
- **A list of kinds to hide in `.claude`.** A later version can add one, so everything is hidden except the instructions.

`tests/ProjectSettingsProof` repeats the measurement. Checked with Claude Code 2.1.358, Codex 0.180.0, OpenCode 1.18.35 and OpenClaw 2026.7.1-2 through the real entrypoints, Cursor
2026.12.29 up to its start, and Git 2.39.5. 100,000 files took 0.2 to 0.3 seconds. Repeat it when a CLI is updated.
