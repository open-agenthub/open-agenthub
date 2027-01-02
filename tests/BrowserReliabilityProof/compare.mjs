import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { emptyBrowserState, launchBrowser } from '../../browser-runtime/test/launch-browser.mjs';
import { BrowserSupervisor } from '../../browser-runtime/supervisor.mjs';

const cleanup = [];
try {
  const cdpUrl = await launchBrowser({ diagnostic: console.log }, cleanup);
  const supervisor = new BrowserSupervisor({ cdpUrl, ...emptyBrowserState, leaseId: 'proof', healthPort: 0 });
  await supervisor.start();
  cleanup.push(() => supervisor.shutdown());
  const child = spawn(process.execPath, ['tests/BrowserReliabilityProof/mcp-click.mjs',
    resolve('agent-runtime/session-agent'), resolve('agent-runtime/browser'), cdpUrl], {
    stdio: 'inherit',
    env: { ...process.env, PROOF_COMPARE: '1', PROOF_SCENARIOS: 'replace,popup,download',
      PROOF_PORT: process.argv.includes('--direct') ? '' : String(supervisor.healthServer.address().port) }
  });
  process.exitCode = await new Promise(resolve => child.on('exit', code => resolve(code ?? 1)));
} finally {
  for (const task of cleanup.reverse()) await task();
}
