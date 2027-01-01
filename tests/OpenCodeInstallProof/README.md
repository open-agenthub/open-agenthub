# OpenCode install proof

Starts the real OpenCode in a small repository and measures what its built-in npm installer does to
the start: peak memory, time until the first model request, and that the policy plugin decides about
the command the model asks for. Run it before raising `OPENCODE_VERSION`, and compare with the numbers in
`docs/agent-runtime-updates.md`, "OpenCode installs in a repository (#1034)".

```bash
node tests/OpenCodeInstallProof/proof.mjs <opencode binary> agent-runtime/opencode [part of a case name ...]
```

The settings under test are the file `etc/npmrc` in the folder above the binary's `bin`. Copy
`agent-runtime/opencode/installer.npmrc` there, or leave it out to see the difference.

Model, hub and most registries are local, and the repository and home folder are thrown away. The
cases named `npmjs` download OpenCode's SDK from the public registry. No account is needed.

**A run above 3000 MB or 100 seconds is stopped** and counts as failed. Set `LIMIT` (MB) for another
limit, and do not run the CLI without one: it has taken several GB within seconds. `KEEP=1` keeps
the home folder of each case with OpenCode's log.
