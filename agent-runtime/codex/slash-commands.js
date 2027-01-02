'use strict';

// Written by tests/SlashCommandProof/record.mjs; run it again when CODEX_VERSION changes (docs/agent-runtime-updates.md).
// Codex lists no custom prompt files under "/" and invokes skills with "$name", whose popup takes the Enter the composer
// sends as "insert" rather than "submit" — so neither is offered here.
const { cli, commands: builtins } = require('./slash-commands.json');

module.exports = { cli, builtins };
