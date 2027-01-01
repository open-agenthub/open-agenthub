'use strict';
// The real session agent around one unattended run: it uploads the transcript and reports the end.
// Only the CLI's arguments come from the caller, to point a fresh home at the stand-in model.
const path = require('node:path');
const runtime = process.env.RUNTIME_SOURCE || path.join(__dirname, '..', '..', 'agent-runtime');
const { createCommonServer } = require(path.join(runtime, 'common', 'server'));
const [agent, ...args] = process.argv.slice(2);
const cmd = process.env[agent.toUpperCase() + '_BIN'] || agent;
const driver = require(path.join(runtime, agent, 'driver'));
process.env.AGENTHUB_WORKDIR = process.cwd();
process.env.AGENTHUB_SESSION_ID = 'job-' + agent;
process.env.AGENTHUB_SKILLS_SYNC_SECONDS = '0';
process.env.TERMINATION_MESSAGE_PATH = path.join(process.env.HOME, 'exit');
// A hook reaches this agent on its own port; 0 would leave it without one.
process.env.AGENTHUB_PORT = '18657';
createCommonServer({ driver: { ...driver, buildCommand: () => ({ cmd, args }) } });
