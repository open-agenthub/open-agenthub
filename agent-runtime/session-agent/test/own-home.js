'use strict';

// An empty home folder for a test file and what it starts, and its path.
//
// Inside an AgentHub session the real one holds a login, a saved conversation and skills, and the
// drivers and hooks look there: with the session's own conversation id on disk, a start became a
// resume and its test failed. Everywhere else the folder is empty, so nobody saw it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'own-home-'));
process.env.HOME = home;
delete process.env.AGENTHUB_SECRETS_DIR;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

module.exports = home;
