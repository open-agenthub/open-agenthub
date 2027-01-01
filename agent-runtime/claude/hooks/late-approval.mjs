#!/usr/bin/env node
// Settles an approval question that Claude Code shows because the hub was away (#1089, docs/agent-workspace.md).
//
//   late-approval.mjs --note   from pretooluse-hook.sh when it gives up on the hub: leaves a note for this call
//   late-approval.mjs --done   from there too, when a call is decided: it was not repeated in vain
//   late-approval.mjs          the PermissionRequest hook: takes the note and keeps asking the hub
//
// Measured with 2.1.358: this hook runs beside the question and its answer closes exactly that one, also much later.
// Once the person has answered it has no effect. "allow" would also answer a question the project itself asks for, so
// an allowed call is closed and made again, and then passes every rule and hook like any other.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import hubWait from '../../common/hub-wait.js';

const { hubError, isPassingStatus } = hubWait;
const env = process.env;
export const REPEAT = 'Open AgentHub can be reached again and allows this call. Nothing was run yet. Repeat exactly the same call, without any change.';
const DENIED = 'Open AgentHub can be reached again and does not allow this call.';
// A call that is closed again and again helps nobody: then the question stays on the screen. This counts one
// closing after another. Identical calls made at once are separate calls, and each is closed once.
const MAX_CLOSINGS = 2;
// Without any question on the screen this often, the person has answered. Once is not enough: the
// screen is redrawn, and the transcript view hides the question for a while.
const MISSES = 3;

// Private to the pod, and not part of any saved state.
const folder = path.join(env.TMPDIR || os.tmpdir(), 'agenthub-late-approvals');
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
export const keyOf = payload => sha(JSON.stringify([payload?.tool_name, payload?.tool_input]));
const counter = key => path.join(folder, key + '.closed');

function closings(key) {
  try { return fs.readFileSync(counter(key), 'utf8').length; } catch { return 0; }
}

function leaveNote(key, note) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, `${key}.${crypto.randomUUID()}`);
  fs.writeFileSync(file + '.new', JSON.stringify(note), { mode: 0o600 });
  fs.renameSync(file + '.new', file + '.note');
}

/** The request of a question that is open because the hub was away; each note is taken once. */
function takeNote(key) {
  let names = [];
  try { names = fs.readdirSync(folder); } catch {}
  for (const name of names.filter(entry => entry.startsWith(key + '.') && entry.endsWith('.note'))) {
    const taken = path.join(folder, name.slice(0, -5) + '.taken');
    try { fs.renameSync(path.join(folder, name), taken); } catch { continue; }
    try { return JSON.parse(fs.readFileSync(taken, 'utf8')); } catch { return null; } finally { fs.rmSync(taken, { force: true }); }
  }
  return null;
}

async function agent(body) {
  const port = /^\d{1,5}$/.test(env.AGENTHUB_PORT || '') ? env.AGENTHUB_PORT : '7681';
  try {
    const response = await fetch(`http://127.0.0.1:${port}/agenthub/turn`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { 'X-Agent-Token': env.AGENTHUB_CALLBACK_TOKEN || '', 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'approval-watch', ...body }) });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}

async function hub(pathname, body) {
  const response = await fetch(env.AGENTHUB_CALLBACK_URL.replace(/\/+$/, '') + pathname, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
    headers: { 'X-Agent-Token': env.AGENTHUB_CALLBACK_TOKEN || '', 'Content-Type': 'application/json', ...(env.AGENTHUB_MODEL_LAUNCH ? { 'X-Agent-Launch': env.AGENTHUB_MODEL_LAUNCH } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).catch(() => { throw hubError('unreachable', true); });
  if (!response.ok) throw hubError('refused', isPassingStatus(response.status));
  const text = await response.text().catch(() => { throw hubError('broke off', true); });
  return JSON.parse(text);
}

function close(message) {
  fs.writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message } } }));
}

// Whether the call has a result by now: it ran or was refused. Claude Code starts the hooks of parallel calls
// together and shows their questions one after another, so the screen alone does not tell whose turn it is.
function resultWatch(file, id) {
  let position = 0, rest = '';
  return () => {
    if (!file || !id) return false;
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const size = fs.fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size - position, 4_000_000));
        if (buffer.length <= 0) return false;
        // A call waits at the end of the transcript, so the first look needs no more than that.
        const from = position || Math.max(0, size - buffer.length);
        position = from + fs.readSync(fd, buffer, 0, buffer.length, from);
        const lines = (rest + buffer.toString('utf8')).split('\n');
        rest = lines.pop();
        return lines.some(line => line.includes(id) && line.includes('"tool_result"') && line.includes(`"tool_use_id":"${id}"`));
      } finally { fs.closeSync(fd); }
    } catch { return false; }
  };
}

async function settle(payload) {
  const key = keyOf(payload), note = env.AGENTHUB_CALLBACK_URL ? takeNote(key) : null;
  if (!note?.request || closings(key) >= MAX_CLOSINGS) return;
  const { watch, screen } = await agent({ waiting: true }) ?? {};
  if (!watch) return;
  // Whatever ends this, the page must not go on saying that the hub is being asked.
  const stop = () => agent({ watch, waiting: false });
  let id = '', filing = null, ended = false, closed = false;
  // `inSession` only when the person's answer is certain: the record names who decided.
  const takeBack = async inSession => { if (id) await hub(`/permission/${id}/expire${inSession ? '?answeredInSession=true' : ''}`, {}).catch(() => {}); };
  const hasResult = resultWatch(payload.transcript_path, note.call);
  // Claude Code ends the hook when the person refuses the call, but also at the hook's limit, and a pod that stops
  // ends it too. Only the call's result tells them apart, and it is written a moment later.
  process.once('SIGTERM', async () => {
    // The question is closed, and what was kept for the repeated call is needed.
    if (closed) return;
    ended = true;
    // A request on its way would be open at the hub without anybody who knows its id.
    await filing;
    let refused = false;
    for (let i = 0; id && i < 10 && !(refused = hasResult()); i++) await sleep(100);
    await Promise.all([takeBack(refused), stop()]);
    process.exit(0);
  });
  // From SIGTERM on only the lines above act: every wait below ends here, and they end the process.
  const unlessEnded = async promise => {
    try { return await promise; } finally { if (ended) await new Promise(() => {}); }
  };
  const finish = message => { closed = true; close(message); };
  const ask = async () => {
    if (id) return hub(`/permission/${id}`);
    const answer = await hub('/permission', note.request);
    if (typeof answer?.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(answer.id)) id = answer.id;
    return answer;
  };
  try {
    if (screen) await watchQuestion();
  } finally { await unlessEnded(stop()); }

  async function watchQuestion() {
    const parent = process.ppid, unit = Number(env.AGENTHUB_LATE_APPROVAL_UNIT_MS) || 1000;
    let pause = 5, misses = 0, away = true;
    // 'open', 'answered', 'hidden' while it cannot be seen, and 'gone' when the turn or the CLI is over.
    const look = async () => {
      if (hasResult()) return 'answered';
      const state = await unlessEnded(agent({ watch }));
      if (process.ppid !== parent || state?.current === false) return 'gone';
      // Without an answer of the session agent nobody has looked at the screen.
      if (!state) return 'hidden';
      misses = state.open ? 0 : misses + 1;
      return !misses ? 'open' : misses < MISSES ? 'hidden' : 'answered';
    };
    for (;;) {
      await unlessEnded(sleep(pause * unit));
      let seen = await look();
      if (seen === 'answered' || seen === 'gone') return unlessEnded(takeBack(seen === 'answered'));
      let answer;
      try {
        const first = !id, asked = ask();
        filing = asked.catch(() => {});
        answer = await unlessEnded(asked);
        if (first && id) answer = { decision: 'filed' };
      } catch (error) {
        if (!error.passing) return;
        pause = Math.min(pause * 2, 60);
        away = true;
        await unlessEnded(agent({ watch, waiting: true }));
        continue;
      }
      if (away) { away = false; await unlessEnded(stop()); }
      if (answer?.decision === 'filed') { pause = 2; continue; }
      if (answer?.decision === 'pending') { pause = 5; continue; }
      if (answer?.decision === 'deny') return finish(DENIED);
      if (answer?.decision !== 'allow' && answer?.decision !== 'allowAlways') return;
      // The question can have been answered while the hub was asked, and then nothing may be left to use later.
      while ((seen = await look()) === 'hidden') await unlessEnded(sleep(unit));
      if (seen !== 'open') return unlessEnded(takeBack(seen === 'answered'));
      // A rule or auto-approve answers the repeated call as well. What a person allowed counts for it once.
      if (id && answer.decision === 'allow' && (await unlessEnded(hub(`/permission/${id}/repeat`, {}).catch(() => null)))?.repeat !== true) return;
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      fs.appendFileSync(counter(key), 'x', { mode: 0o600 });
      return finish(REPEAT);
    }
  }
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const payload = JSON.parse(raw);
  if (process.argv[2] === '--note') leaveNote(keyOf(payload), { call: payload.tool_use_id, request: JSON.parse(env.AGENTHUB_LATE_REQUEST || 'null') });
  else if (process.argv[2] === '--done') fs.rmSync(counter(keyOf(payload)), { force: true });
  else await settle(payload);
}

// Whatever fails here, the question stays with the person.
main().catch(() => {}).finally(() => process.exit(0));
