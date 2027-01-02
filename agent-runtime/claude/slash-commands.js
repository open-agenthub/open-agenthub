'use strict';

const path = require('node:path');
// Written by tests/SlashCommandProof/record.mjs; run it again when CLAUDE_CODE_VERSION changes (docs/agent-runtime-updates.md).
const { cli, commands: builtins } = require('./slash-commands.json');

// Where Claude Code loads custom commands and skills from: the user's and the project's
// .claude directory, and plugins. Skills are invoked as /<name> like commands.
function sources({ home, cwd }) {
  return [
    { kind: 'commands', dir: path.join(cwd, '.claude', 'commands'), namespaced: true },
    { kind: 'commands', dir: path.join(home, '.claude', 'commands'), namespaced: true },
    { kind: 'skills', dir: path.join(cwd, '.claude', 'skills') },
    { kind: 'skills', dir: path.join(home, '.claude', 'skills') },
    // The later file wins, as in the CLI.
    { kind: 'plugins', dir: path.join(home, '.claude', 'plugins'), settings: [path.join(home, '.claude', 'settings.json'),
      path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json')] }
  ];
}

module.exports = { cli, builtins, sources };
