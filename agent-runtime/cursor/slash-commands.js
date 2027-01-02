'use strict';

const path = require('node:path');
// Written by tests/SlashCommandProof/record.mjs; run it again when CURSOR_AGENT_VERSION changes (docs/agent-runtime-updates.md).
const { cli, commands: builtins } = require('./slash-commands.json');

// The command directories the bundle loads: the project's and the user's, in both its own and
// Claude Code's layout.
function sources({ home, cwd }) {
  return [
    { kind: 'commands', dir: path.join(cwd, '.cursor', 'commands') },
    { kind: 'commands', dir: path.join(cwd, '.claude', 'commands') },
    { kind: 'commands', dir: path.join(home, '.cursor', 'commands') },
    { kind: 'commands', dir: path.join(home, '.claude', 'commands') }
  ];
}

module.exports = { cli, builtins, sources };
