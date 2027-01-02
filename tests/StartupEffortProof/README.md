# Thinking effort on the first unattended turn

Install the pinned CLIs as in ../ModelSwitchProof. Set CLIS to the directory containing
node_modules and CLAUDE_BIN to its node_modules/.bin/claude. From the repository root run
each command separately with a clean environment and no provider credentials.

    node tests/StartupEffortProof/run.mjs claude high
    node tests/StartupEffortProof/run.mjs codex high

The runtime driver builds the unattended command. A loopback provider checks the effort
in the first request carrying the task. This checks the command and wire format only.
The server tests exercise the catalog check and fallback separately.
