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
// A call that is closed again and again helps nobody: then the question stays on the screen.
const MAX_CLOSINGS = 2;
// An answer by the person is noticed after this many looks without the question. One is not enough: the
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

function leaveNote(key, request) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, `${key}.${crypto.randomUUID()}`);
  fs.writeFileSync(file + '.new', request, { mode: 0o600 });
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

async function settle(payload) {
  const key = keyOf(payload);
  const request = env.AGENTHUB_CALLBACK_URL ? takeNote(key) : null;
  // Every question is counted, also one that is none of ours: the next one tells that this one is gone.
  const { watch, screen } = await agent({ waiting: Boolean(request) }) ?? {};
  if (!request || !watch || !screen || closings(key) >= MAX_CLOSINGS) return;

  const parent = process.ppid, unit = Number(env.AGENTHUB_LATE_APPROVAL_UNIT_MS) || 1000;
  let id = '', pause = 5, misses = 0;
  const answered = async () => { if (id) await hub(`/permission/${id}/expire?answeredInSession=true`, {}).catch(() => {}); };
  // Claude Code ends the hook when the person refuses the call.
  process.once('SIGTERM', () => { void answered().finally(() => process.exit(0)); });
  const stillOpen = async () => {
    const state = await agent({ watch });
    if (process.ppid !== parent || state?.current === false) return false;
    misses = state?.open ? 0 : misses + 1;
    return misses < MISSES;
  };

  for (;;) {
    await sleep(pause * unit);
    if (!await stillOpen()) return answered();
    let answer;
    try {
      answer = await hub(id ? `/permission/${id}` : '/permission', id ? undefined : request);
    } catch (error) {
      if (!error.passing) return;
      pause = Math.min(pause * 2, 60);
      await agent({ watch, waiting: true });
      continue;
    }
    if (!id && typeof answer?.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(answer.id)) {
      id = answer.id;
      pause = 2;
      // From here on it is an ordinary question that can be answered in two places.
      await agent({ watch, waiting: false });
      continue;
    }
    if (answer?.decision === 'pending') { pause = 5; continue; }
    if (answer?.decision === 'deny') return close(DENIED);
    if (answer?.decision !== 'allow' && answer?.decision !== 'allowAlways') return;
    // The question can have been answered while the hub was asked, and then nothing may be left to use later.
    const state = await agent({ watch });
    if (!state?.current || !state.open) { if (state?.current && ++misses < MISSES) { pause = 1; continue; } return answered(); }
    // A rule or auto-approve answers the repeated call as well. What a person allowed counts for it once.
    if (id && answer.decision === 'allow' && (await hub(`/permission/${id}/repeat`, {}).catch(() => null))?.repeat !== true) return;
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.appendFileSync(counter(key), 'x', { mode: 0o600 });
    return close(REPEAT);
  }
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const payload = JSON.parse(raw);
  if (process.argv[2] === '--note') leaveNote(keyOf(payload), env.AGENTHUB_LATE_REQUEST || '');
  else if (process.argv[2] === '--done') fs.rmSync(counter(keyOf(payload)), { force: true });
  else await settle(payload);
}

// Whatever fails here, the question stays with the person.
main().catch(() => {}).finally(() => process.exit(0));
