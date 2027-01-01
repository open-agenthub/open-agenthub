// Started by own-hooks.js with an empty environment: own-hook.mjs <event> <command>. Replaces itself with the command.
import fs from 'node:fs';
import hooks from './own-hooks.js';

const [event, command] = process.argv.slice(2);
try {
  process.execve('/usr/bin/env', ['env', 'bash', '-c', command], JSON.parse(fs.readFileSync(hooks.ENV_FILE, 'utf8')));
} catch (error) {
  console.error(`AgentHub could not check this: ${error.code || 'error'}. Restart the agent.`);
  // Only 2 stops a tool. With any other code the CLI goes on, and a rule of the project could allow the call.
  process.exit(event === 'PreToolUse' ? 2 : 1);
}
