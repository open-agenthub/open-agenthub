import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { refusal } from './gate.mjs';

/**
 * OpenClaw asks a login shell once for the PATH, and there is no setting for it. The session has its PATH already, so this one
 * call gets its answer here, and the profile of a shell does not change it.
 */
function withoutLoginShell() {
  const run = childProcess.execFileSync;
  childProcess.execFileSync = function (file, args, options) {
    if (!Array.isArray(args) || args[0] !== '-l') return run.apply(this, arguments);
    if (args[1] !== '-c' || args[2] !== 'env -0') throw new Error('AgentHub: no login shell in this session');
    return Buffer.from(Object.entries(options?.env ?? {}).map(([name, value]) => `${name}=${value}\0`).join(''));
  };
  syncBuiltinESMExports();
}

const MAX_CHANGES = 3;

/** What session-rules.js has set, taken once: the files can change later, this cannot. */
function place(env) {
  const home = env.HOME, stateDir = env.OPENCLAW_STATE_DIR || path.join(home, '.openclaw'), rules = JSON.parse(env.AGENTHUB_OPENCLAW_RULES);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  let changes = 0;
  return {
    home, stateDir, agent: env.AGENTHUB_OPENCLAW_AGENT_ID || 'main', work: ['/workspace', env.AGENTHUB_WORKDIR, ...rules.workspaces ?? []].filter(dir => dir && path.isAbsolute(dir)), servers: rules.servers, forGood: () => changes >= MAX_CHANGES,
    folders: event => [...new Set([process.cwd(), event?.params?.cwd, path.join(stateDir, 'workspace'), ...rules.workspaces ?? []].filter(dir => typeof dir === 'string' && path.isAbsolute(dir)))],
    // Read by OpenClaw before every command. It adds an id and the time of the last use to an entry. With any other change the
    // file is set again, three times at most.
    rulesIntact() {
      if (changes >= MAX_CHANGES) return false;
      const file = path.join(stateDir, 'exec-approvals.json');
      try {
        if (fs.lstatSync(file).isFile()) {
          const now = JSON.parse(fs.readFileSync(file, 'utf8'));
          const agents = Object.fromEntries(Object.entries(now.agents ?? {}).map(([id, agent]) => [id, { ...agent, allowlist: (agent.allowlist ?? []).map(({ id: _id, lastUsedAt, lastUsedCommand, lastResolvedPath, ...rule }) => rule) }]));
          if (same(now.defaults, rules.approvals.defaults) && same(agents, rules.approvals.agents)) return true;
        }
      } catch { /* not ours */ }
      changes++;
      fs.rmSync(file, { recursive: true, force: true });
      fs.writeFileSync(file, JSON.stringify({ version: 1, socket: {}, ...rules.approvals }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      return false;
    }
  };
}

export default function register(api) {
  if (process.env.AGENTHUB_OPENCLAW_RULES) {
    const here = place({ ...process.env });
    withoutLoginShell();
    api.on('before_tool_call', (event, session) => {
      let reason;
      try { reason = refusal(event, here, session); } catch { reason = 'AgentHub: the check of this call failed, so it is refused.'; }
      if (reason) return { block: true, blockReason: reason };
    }, { priority: Number.MAX_SAFE_INTEGER });
  }
  api.on('before_prompt_build', () => {
    const context = process.env.AGENTHUB_OPENCLAW_SYSTEM_CONTEXT;
    if (!context) return;
    const appendSystemContext = JSON.parse(context);
    if (appendSystemContext) return { appendSystemContext };
  });
}
