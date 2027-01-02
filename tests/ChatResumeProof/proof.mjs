import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const files = process.env.FILE_PROOF === '1';
const host = 'http://127.0.0.1:8658';
const model = 'http://127.0.0.1:18613';
const runtime = path.resolve('agent-runtime');
const requests = path.resolve(process.argv[2], 'requests');
const get = async route => (await fetch(host + route)).json();
const calls = async () => (await get('/__relay/calls')).map(c => JSON.parse(c.body).text || '');
async function until(check, label) {
  for (let i = 0; i < 180; i++) {
    if (await check()) return;
    await sleep(250);
  }
  throw Error(label + JSON.stringify(await calls()));
}
let serial = 100;
async function chat(agent, text, reject = false, file = null) {
  const telegram = agent !== 'codex';
  const data = telegram ? { message: { chat: { id: 5, type: reject ? 'group' : 'private' },
    from: { id: 5 }, message_thread_id: agent === 'schedule' ? 33 : 11, message_id: ++serial, text } } :
    { event: { type: 'message', channel: 'C0PROOF', user: reject ? 'U_VICTOR' : 'U_CAROL',
      ts: '1700000001.' + (++serial), thread_ts: '1700000000.000200', text } };
  if (file && telegram) {
    delete data.message.text;
    data.message.caption = text;
    if (file === 'photo') data.message.photo = [{ file_id: 'small' }, { file_id: file }];
    else data.message.document = { file_id: file, file_name: file === 'bad' ? 'photo.jpg' : 'my report.pdf' };
  } else if (file) {
    data.event.subtype = 'file_share';
    data.event.files = [{ id: file, url_private_download: 'https://example.com/ignored' }];
  }
  const res = await fetch(host + (telegram ? '/__tg/update' : '/__slack/envelope'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data)
  });
  assert.ok(res.ok);
}
async function run(source) {
  const copy = source === 'schedule';
  const agent = copy ? 'claude' : source;
  const home = fs.mkdtempSync('/tmp/chat-resume-');
  console.log(agent, home);
  const marker = crypto.randomUUID();
  let id = copy ? source : 's-' + agent;
  const state = () => get('/__resume/' + id);
  const env = {
    PATH: process.env.PATH, HOME: home, CODEX_HOME: home + '/.codex', MOCK_KEY: 'proof-key',
    ANTHROPIC_BASE_URL: model, ANTHROPIC_API_KEY: 'proof-key', TERM: 'xterm-256color', LANG: 'C.UTF-8',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', TMPDIR: '/tmp',
    RUNTIME: runtime, NODE_PATH: runtime + '/session-agent/node_modules', AGENTHUB_WORKDIR: home,
    AGENTHUB_CLAUDE_SESSION_ID: crypto.randomUUID(), AGENTHUB_SESSION_ID: id
  };
  fs.mkdirSync(env.CODEX_HOME);
  fs.mkdirSync(home + '/.claude');
  fs.writeFileSync(env.CODEX_HOME + '/config.toml', `model = "gpt-5.1"
model_provider = "mock"
[model_providers.mock]
name = "mock"
base_url = "${model}/v1"
wire_api = "responses"
env_key = "MOCK_KEY"
supports_websockets = false
request_max_retries = 0
[projects."${home}"]
trust_level = "trusted"
`);
  fs.writeFileSync(home + '/.claude.json', JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark',
    autoUpdates: false, customApiKeyResponses: { approved: ['proof-key'], rejected: [] },
    projects: { [home]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
  if (!copy) execFileSync(agent, agent === 'claude' ? ['-p', 'seed-' + marker, '--session-id', env.AGENTHUB_CLAUDE_SESSION_ID]
    : ['exec', '--skip-git-repo-check', 'seed-' + marker], { env, cwd: home, timeout: 35000, stdio: 'pipe' });
  if (agent === 'codex') {
    // The autonomous driver saves the exact rollout because --last can select a different thread.
    const rollout = fs.readdirSync(env.CODEX_HOME + '/sessions', { recursive: true }).find(f => f.endsWith('.jsonl'));
    fs.writeFileSync(env.CODEX_HOME + '/agenthub-thread-id', rollout.slice(-42, -6));
  }
  const { hooks } = JSON.parse(execFileSync('bash', [runtime + '/claude/hooks/mcp-policy-hook.sh', '--settings'], { env }));
  fs.writeFileSync(home + '/.claude/settings.json', JSON.stringify({ hooks: {
    Stop: hooks.Stop, UserPromptSubmit: hooks.UserPromptSubmit
  } }));
  const before = (await calls()).length;
  const starts = (await state()).starts;
  if (!copy) {
    const counts = await get('/__counts');
    await chat(agent, 'denied', true, files ? 'photo' : null);
    await until(async () => (await calls()).slice(before).some(text =>
      text.includes(agent === 'claude' ? 'private chat' : 'Collaborator')), 'refusal');
    assert.deepEqual(await get('/__counts'), counts);
    if (agent === 'claude') {
      await fetch(host + '/__limit/1', { method: 'POST' });
      await chat(agent, 'over limit');
      await until(async () => (await calls()).some(text => text.includes('Running session limit')), 'quota');
      await fetch(host + '/__limit/50', { method: 'POST' });
    }
    assert.equal((await state()).starts, starts);
  }
  await chat(source, 'first-' + marker, false, files ? 'report' : null);
  await chat(source, files ? '' : 'second-' + marker, false, files ? 'photo' : null);
  if (copy) {
    await until(async () => (await get('/__copy')).target, 'scheduled copy');
    const result = await get('/__copy');
    assert.equal(result.schedule, '0 6 * * *');
    id = result.target;
    env.AGENTHUB_SESSION_ID = id;
  }
  await until(async () => (await state()).info.phase === 'Pending', 'conversion');
  const log = fs.openSync(home + '/runtime.log', 'w');
  const child = spawn(process.execPath, ['-e',
    'require(process.env.RUNTIME+"/common/server").createCommonServer({driver:require(process.env.RUNTIME+"/' + agent + '/driver")})'],
  { cwd: home, detached: true, stdio: ['ignore', log, log], env: { ...env,
    AGENTHUB_CALLBACK_URL: host + '/internal/sessions/' + id, AGENTHUB_CALLBACK_TOKEN: copy ? 'proof-copy-' + id : 'proof-token-' + agent,
    AGENTHUB_FILE_ROOT: home + '/files', AGENTHUB_MODE: 'interactive', AGENTHUB_PORT: '18658', AGENTHUB_RESUME: copy ? '0' : '1',
    AGENTHUB_STATE_RESTORED: copy ? '0' : '1', AGENTHUB_SKILLS_SYNC_SECONDS: '0' } });
  try {
    await until(() => fs.readdirSync(requests).some(file => {
      const body = fs.readFileSync(path.join(requests, file), 'utf8');
      if (files) return body.includes('seed-' + marker) && body.includes('first-' + marker)
        && body.includes('/my-report.pdf') && body.includes('/photo.jpg');
      return ['seed-', 'first-', 'second-'].slice(copy ? 1 : 0).every(prefix => body.includes(prefix + marker));
    }), 'model did not see saved context and both replies');
    await until(async () => (await calls()).slice(before).some(text => text.includes(' — done') && (!files || text.includes(agent + ' deploy bot'))), 'completion');
    assert.equal((await state()).starts, starts + 1);
    const sent = (await calls()).slice(before);
    assert.equal(sent.filter(text => text.includes(copy ? 'fresh interactive copy' : 'restarted interactively')).length, 1);
    if (files) {
      const paths = fs.readdirSync(home + '/files', { recursive: true });
      for (const [name, magic] of [['photo.jpg', 'ffd8ff'], ['my-report.pdf', '25504446']]) {
        const matches = paths.filter(p => p.endsWith('/' + name));
        assert.equal(matches.length, 1);
        assert.ok(fs.readFileSync(home + '/files/' + matches[0]).toString('hex').startsWith(magic));
      }
      async function refuse(file, message, downloads) {
        const start = (await calls()).length;
        const before = await get('/__counts');
        await chat(source, 'refuse', false, file);
        await until(async () => (await calls()).slice(start).some(t => t.includes(message)), message);
        assert.equal((await get('/__counts')).downloads, before.downloads + downloads);
      }
      await refuse('huge', 'too large', 0);
      await refuse('redirect', 'Could not download', 1);
      if (agent === 'codex') await refuse('external', 'Could not download', 0);
      await refuse('bad', 'Unsupported file', 1);
      await chat(source, 'running-' + marker, false, 'report');
      await until(() => fs.readdirSync(requests).some(file =>
        fs.readFileSync(path.join(requests, file), 'utf8').includes('running-' + marker)), 'running upload');
      await refuse('report', 'quota reached', 0);
    }
    console.log(source, 'PASS', sent);
  } finally {
    if (child.exitCode === null) process.kill(-child.pid, 'SIGTERM');
    await sleep(1500);
  }
}
// One agent never gets ready. Needs a database in which Claude's session was not restarted yet.
async function stuck() {
  const heard = text => until(async () => (await calls()).some(t => t.includes('claude deploy bot') && t.includes(text)), text);
  await chat('claude', 'nobody reads this');
  await heard('restarted interactively');
  await run('schedule');
  const pause = await fetch(host + '/__pause/s-claude', { method: 'POST' });
  assert.equal(pause.status, 200, await pause.text());
  await heard('The session stopped before your message was delivered');
  console.log('stuck PASS: another reply arrived meanwhile, and the session could be paused');
}
for (const agent of process.argv.slice(3).length ? process.argv.slice(3) : ['claude', 'codex', 'schedule']) await (agent === 'stuck' ? stuck() : run(agent));
