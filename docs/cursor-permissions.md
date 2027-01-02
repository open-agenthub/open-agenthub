# Permissions of a project in Cursor

In a Cursor session only the session's own list allows something. What a project allows in its files does not count; what it forbids does.

Cursor has no hook that asks the hub, so without auto-approve this list is what decides: an unattended session may do nothing else, and
an interactive one asks in the terminal. Cursor takes permissions from two files of a project:

| File | What Cursor does with it | What AgentHub does |
|---|---|---|
| `.cursor/cli.json`, from the repository's root down to the start folder | Its lists replace those of the session | The driver starts the CLI with `--disable-project-configs` |
| `.claude/settings.json` in the root | Its lists are added. `Bash(...)` means the same as `Shell(...)`. Only a file with both `allow` and `deny` counts | The file is kept out of the folder while it allows something, and only for Cursor |

`cursor/project-permissions.js` copies the `deny` entries of both files into the session's own list. The entries that no longer
allow anything are named to the agent and in the session's menu, so that somebody can add them to the session. They are written there in the same way.

A refusal that names an MCP server of the session, `Mcp(docs.example:ping)`, holds under the name the session gives that server as well
([mcp-server-names.md](mcp-server-names.md)). Cursor compares the names as text, so the entry for `docs_example` is added to the list. The written name is compared as the CLI does it: without
spaces around it and without Cursor's own suffix `::mcpScope:…`, up to the first colon. A name that holds a colon counts as a whole as well. *Rejected:
replacing the entry*, because the project can have a server of its own with the written name.

With `--force` the list does not count, and then the Claude file stays. That is only an unattended session with auto-approve.
An interactive one goes by the list in any case.

## Keeping the Claude file out

It happens when the pod starts and again before every start of the CLI, for example after a change of the account: a pull can have brought the
file in between. The file that counts is the one the system opens, whatever links lead to it.

1. **Git hides it** if Git knows the file as it is, as in [project-agent-settings.md](project-agent-settings.md). `git status` is clean. A link
   in place of the file is hidden itself, because the project can need its target elsewhere. Behind a linked `.claude` the file is hidden, so that the
   instructions beside it stay. In a `.claude` that is a submodule, that repository hides it. Nothing outside the project is touched: if the links lead
   there, the last link inside is taken away.
2. **Otherwise it gets another name**, `settings.json.agenthub-set-aside`: a new or changed file, or when Git is busy. A committed version comes
   back first and is hidden, so the next commit has neither a deletion nor the renamed file (one line in `.git/info/exclude`).

AgentHub never gives the old name back by itself. The agent, the terminal and the session's menu show the command for it, `mv -i -- …`, always whole: if a
name is too long or unusual to show, they say what to look for instead. With Cursor the file
would be renamed again at the next start, so it is for another agent, or for after the `allow` list is gone. A change of the provider, which clones the
repository anew, counts a renamed file as work that is not saved.

- **A change that is already staged** stays staged, and Git hides the file. `git status` shows it; the folder does not.
- **A file that cannot be judged**, over 1 MiB or no JSON, counts as one that allows something. Its refusals are then not known and do not count.
- **A merge conflict:** with its marks the file is no JSON, Cursor takes nothing from it, and it stays where it is. Without marks, for example because
  one side deleted it, it is renamed, and `git add -A` then takes the deletion.
- **If neither works**, the CLI does not start. The session ends as failed and shows the reason. So `.claude` needs write permission.

## The option is not in the CLI's help

`--disable-project-configs` is hidden, so a new version can drop it without a word, and an unknown option ends every start. The image build therefore runs the CLI
in a folder with a broken `.cursor/cli.json`. That only works with the option, so a version without it does not become an image.

## What this costs

- Somebody who allows commands for Cursor in the repository on purpose enters them in the session instead.
- While the Claude file is out of the folder, its hooks do not run in Cursor either.

## Limits

- A file that appears while the CLI runs is not looked at before the next start. The CLI itself reads it only at its start.
- Somebody who deletes the file without committing that, while a renamed one lies beside it, no longer sees the deletion in `git status`: the committed
  file is taken for one that an earlier start could only rename.
- `.cursor/permissions.json` of a project can hold instructions for Cursor's own automatic review. We saw no effect on the list. Somebody who
  switches to that mode in the terminal leaves the list behind, and then these instructions can count.

## Rejected

- **Merging our list last**: Cursor has no later place.
- **Changing the project's file**: the agent could commit it.
- **Giving the renamed file its name back by itself**, for another agent: it needs to know which of two versions the person wants, and a wrong
  guess overwrites work.
- **Leaving the renamed file visible for Git**: `git add -A` would commit it.
- **Refusing the start**, for every project with such a file or only when Git cannot hide it: without a session nobody can commit or undo the change.
- **Checking the option at the start of a session**: it costs a start of the CLI each time and fails too late.
