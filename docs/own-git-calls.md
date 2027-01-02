# Git calls of the session agent

The session agent runs Git by itself: for the view of changes, for the check before a save, and for the agent settings a repository brings. Git can start
programs that the configuration of a repository or a person names. Nobody has asked for these calls, so they start none.
`common/own-git.js` prepares every one of them, and a test fails for a call that goes past it.

- **Fixed settings** win over every file: no monitor for changed files, no hooks, no external diff, no credential helper, no SSH command, no server.
- **Filters and diff drivers** have names of their own, so they cannot be switched off with one setting. Their names are read first, from every file Git
  reads for the folder, and each is switched off.
- **Submodules** count as changed when they are at another commit. Git is not started inside them, because it reads their own configuration there.
- **What the agent or a person runs is not touched.** Their `git commit`, `git push`, hooks and filters work as always.

## What somebody can notice

Git LFS and git-crypt stay on if they are set up exactly as they do it themselves. Files with any other filter are compared as they lie in the folder, so the view
of changes can show such a file as changed although `git status` does not. Files changed inside a submodule are listed under the submodule,
and no longer also as a change of the repository around it. With 200 changed files the view takes 0.8 instead of 0.4 seconds.

## Rejected

- **Options at each call.** Some calls had them, others did not, and a filter cannot be switched off without its name.
- **Refusing to show a repository with a filter**: the files without one are still worth showing.
