import fs from 'node:fs';
import { mergeClaudeMcp } from '../browser/configure-claude.mjs';

const file = process.argv[2];
const config = mergeClaudeMcp(JSON.parse(fs.readFileSync(file, 'utf8')), process.env.RUNTIME);
// Cursor filters the environment of stdio servers. Resolve these in the CLI so the token
// never becomes part of the restored config or a command line.
config.mcpServers.agenthub_browser.env = {
  AGENTHUB_CALLBACK_URL: '${env:AGENTHUB_CALLBACK_URL}',
  AGENTHUB_CALLBACK_TOKEN: '${env:AGENTHUB_CALLBACK_TOKEN}'
};
fs.writeFileSync(file, JSON.stringify(config) + '\n', { mode: 0o600 });
