// End-to-end proof for decision_request (#613): a real pinned CLI (Claude Code or Codex) calls the
// tool through the real in-pod agenthub_sessions MCP server, against the real backend controllers
// and Postgres (Host/). People act over the real HTTP API with their roles from real shares:
// a stranger and a viewer are refused, a collaborator answers after ANSWER_AFTER seconds, the owner's
// later answer is a conflict, and the CLI's tool result carries the collaborator's answer.
//
//   AGENT=claude|codex RUNTIME=<dir> CLI_BIN=<dir with claude/codex> MCP_CONFIG_JS=<codex/mcp-config.js>
//   HOST=http://127.0.0.1:8613 MODEL=http://127.0.0.1:18613 OUT=<dir> ANSWER_AFTER=75 node proof.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const agent = process.env.AGENT || 'claude';
const host = process.env.HOST || 'http://127.0.0.1:8613';
const model = process.env.MODEL || 'http://127.0.0.1:18613';
const runtime = process.env.RUNTIME;
const out = process.env.OUT || '.';
const answerAfter = Number(process.env.ANSWER_AFTER ?? 75) * 1000;
const sessionId = `s-${agent}`;
const token = `proof-token-${agent}`;
const home = fs.mkdtempSync(path.join(out, `${agent}-home-`));
const checks = [];
const check = (ok, what, detail) => { checks.push({ ok: !!ok, what, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(user, method, url, body) {
  const res = await fetch(`${host}${url}`, {
    method, headers: { 'X-Proof-User': user, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: res.status, json };
}

const callbackEnv = {
  AGENTHUB_CALLBACK_URL: `${host}/internal/sessions/${sessionId}`,
  AGENTHUB_CALLBACK_TOKEN: token,
  AGENTHUB_SESSION_ID: sessionId,
  RUNTIME: runtime
};
const prompt = 'PROOF-613: before deploying, ask the owner with decision_request and report the answer.';
let child;
const started = Date.now();
if (agent === 'claude') {
  const mcp = path.join(home, 'mcp.json');
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { agenthub_sessions: {
    command: process.execPath, args: [path.join(runtime, 'sessions/server.mjs')], env: callbackEnv } } }));
  child = spawn(path.join(process.env.CLI_BIN, 'claude'), ['-p', prompt, '--mcp-config', mcp, '--strict-mcp-config',
    '--allowedTools', 'mcp__agenthub_sessions__decision_request', '--output-format', 'text'], {
    cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: home, ANTHROPIC_BASE_URL: model, ANTHROPIC_API_KEY: 'proof-key',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }
  });
} else {
  // The built-in server block exactly as the runtime's entrypoint generates it.
  const require = createRequire(import.meta.url);
  const { builtinToml } = require(path.resolve(process.env.MCP_CONFIG_JS));
  const block = builtinToml({ ...callbackEnv, AGENTHUB_SPAWN_MCP_ENABLED: '1' }, process.execPath);
  fs.writeFileSync(path.join(home, 'config.toml'), [
    'model = "gpt-5.1"', 'model_provider = "mock"', '',
    '[model_providers.mock]', 'name = "mock"', `base_url = "${model}/v1"`, 'wire_api = "responses"', 'env_key = "MOCK_KEY"', '',
    block
  ].join('\n'));
  console.log(`codex sessions block:\n${block.split('\n\n').find(b => b.includes('agenthub_sessions'))}`);
  child = spawn(path.join(process.env.CLI_BIN, 'codex'), ['exec', '--dangerously-bypass-approvals-and-sandbox',
    '--skip-git-repo-check', prompt], {
    cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, MOCK_KEY: 'proof-key', ...callbackEnv }
  });
}
let output = '';
child.stdout.on('data', d => { output += d; });
child.stderr.on('data', d => { output += d; });
const exited = new Promise(resolve => child.on('exit', code => resolve(code)));

// 1. The question arrives in the owner's inbox.
let item;
for (let i = 0; i < 120 && !item; i++) {
  const inbox = await api('alice', 'GET', '/api/decisions');
  item = (inbox.json ?? []).find(d => d.sessionId === sessionId && d.status === 'pending');
  if (!item) await sleep(1000);
}
check(item, 'the real CLI\'s decision_request reached the owner\'s inbox', item && `${item.id} "${item.question}" after ${Math.round((Date.now() - started) / 1000)}s`);
if (!item) { child.kill(); console.log(output); finish(); }
check(item.canAnswer === true && JSON.stringify(item.options) === '["Deploy now","Wait until Monday"]' && item.urgency === 'high'
  && item.context.includes('\n'), 'owner sees options, urgency, multi-line context and may answer');
check((await api('alice', 'GET', `/__session/${sessionId}`)).json?.questionPending === true, 'the session is flagged as waiting for its owner');

// 2. Roles.
const viewer = (await api('victor', 'GET', '/api/decisions')).json?.find(d => d.id === item.id);
check(viewer && viewer.canAnswer === false, 'a viewer sees the request but may not answer it');
check((await api('victor', 'POST', `/api/decisions/${item.id}/answer`, { option: 0 })).status === 403, 'a viewer\'s answer is refused (403)');
check((await api('mallory', 'GET', `/api/decisions/${item.id}`)).status === 404, 'a stranger cannot read it (404)');
check((await api('mallory', 'POST', `/api/decisions/${item.id}/answer`, { option: 0 })).status === 404, 'a stranger\'s answer is refused (404)');
check(!(await api('mallory', 'GET', '/api/decisions')).json?.some(d => d.id === item.id), 'a stranger\'s inbox does not list it');

// ALLOW_TEXT=0 (model.mjs): a gate the agent restricted to its options. Otherwise the CLI sent nothing
// about typed answers, or true, and they are accepted.
const gate = process.env.ALLOW_TEXT === '0';
check(item.allowText === !gate, gate ? 'the agent turned typed answers off for this request' : 'typed answers are accepted beside the options');
if (gate) {
  const refused = await api('alice', 'POST', `/api/decisions/${item.id}/answer`, { text: 'something else' });
  check(refused.status === 400 && refused.json?.error === 'option_required', 'even the owner\'s typed answer is refused (400)');
}

// 3. A collaborator answers late — past Codex's default 60 s MCP limit.
const wait = answerAfter - (Date.now() - started);
if (wait > 0) await sleep(wait);
// ANSWER_BY=browser: someone else answers (browser.mjs, in Chromium); this side only waits for it.
// ANSWER_BY=browser also covers the chat relays (relay.mjs): the answer comes from elsewhere.
const answerer = process.env.ANSWER_BY === 'browser' ? (process.env.ANSWERER || 'alice') : 'carol';
const via = process.env.ANSWER_VIA || 'web';
// ANSWER_TEXT: the answer is typed in the person's own words instead of one of the options (#795).
const typed = process.env.ANSWER_TEXT;
const expected = typed || 'Wait until Monday';
let answered;
if (process.env.ANSWER_BY === 'browser') {
  for (let i = 0; i < 300; i++) {
    answered = await api('alice', 'GET', `/api/decisions/${item.id}`);
    if (answered.json?.status !== 'pending') break;
    await sleep(1000);
  }
} else {
  answered = await api('carol', 'POST', `/api/decisions/${item.id}/answer`, typed ? { text: typed } : { option: 1 });
}
check(answered.status === 200 && answered.json?.answeredBy === answerer, `${answerer} answers`, `HTTP ${answered.status} after ${Math.round((Date.now() - started) / 1000)}s`);
check((await api('alice', 'POST', `/api/decisions/${item.id}/answer`, { option: 0 })).status === 409, 'a second answer is a conflict (first answer wins)');

// 4. The CLI gets the answer.
const code = await Promise.race([exited, sleep(Number(process.env.EXIT_WAIT_MS || 240_000)).then(() => 'timeout')]);
if (code === 'timeout') child.kill();
const modelLog = fs.existsSync(path.join(out, 'model.log')) ? fs.readFileSync(path.join(out, 'model.log'), 'utf8') : '';
const resultLine = (modelLog.split('\n').filter(l => l.includes(agent === 'claude' ? 'claude tool_result' : 'codex function_call_output')).at(-1) ?? '').replaceAll('\\', '');
check(/"status":"answered"/.test(resultLine) && resultLine.includes(`"answer":"${expected}"`) && resultLine.includes(`"answeredBy":"${answerer}"`) && resultLine.includes(`"answeredVia":"${via}"`),
  `the ${agent} CLI's tool result carries the person's answer`, resultLine.slice(0, 300));
check(typed
  ? resultLine.includes('"freeText":true') && resultLine.includes(`The person answered in their own words: ${typed}`)
    && resultLine.includes('"question":"Deploy release 2.4 to production now?"') && !resultLine.includes('"option":')
  : resultLine.includes('"option":1') && !resultLine.includes('freeText'),
typed ? 'the tool result says it is the person\'s own words, with the question' : 'the tool result carries the option\'s index and is not marked as free text');
check(output.includes('DECIDED'), `the ${agent} CLI finished its turn with the answer`, `exit ${code}`);

// 5. Audit and flag.
const history = (await api('victor', 'GET', `/api/sessions/${sessionId}/decisions`)).json ?? [];
const audited = history.find(d => d.id === item.id);
check(audited && audited.answeredBy === answerer && audited.answeredVia === via && audited.answer === expected && audited.answerOption === (typed ? null : 1) && audited.resolvedAt,
  'the history keeps who answered what, where and when', audited && `${audited.answeredBy} via ${audited.answeredVia} at ${audited.resolvedAt}`);
check((await api('alice', 'GET', `/__session/${sessionId}`)).json?.questionPending === false, 'the waiting flag is cleared');
finish();

function finish() {
  fs.writeFileSync(path.join(out, `${agent}-cli-output.txt`), output);
  const result = { agent, pass: checks.every(c => c.ok), passed: checks.filter(c => c.ok).length, total: checks.length };
  console.log(`RESULT ${JSON.stringify(result)}`);
  process.exit(result.pass ? 0 : 1);
}
