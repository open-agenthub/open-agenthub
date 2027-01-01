// Started by common/builtin-servers.js with an empty environment. Replaces itself with the server, so that
// Node already starts with the pod's own values: it reads proxy and CA settings before any script runs.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import builtins from './builtin-servers.js';

const server = fileURLToPath(new URL(`../${process.argv[2]}/server.mjs`, import.meta.url));
process.execve(process.execPath, [process.execPath, server], JSON.parse(fs.readFileSync(builtins.ENV_FILE, 'utf8')));
