'use strict';

const path = require('node:path');
const { MODEL_ID } = require('./model-catalog');

function modelFrom(agent, row) {
  const m = row.message;
  if (agent === 'Claude' && row.type === 'assistant' && !row.isSidechain && !row.agentId && m?.role === 'assistant')
    return m.model;
  if (agent === 'Codex' && row.type === 'token_usage_record') return row.payload?.model;
  if (agent === 'OpenClaw' && row.type === 'message' && m?.role === 'assistant' && !m.isError &&
      m.stopReason !== 'error' && m.provider && m.model) return m.provider + '/' + m.model;
}

// A restored transcript can be weeks long. Only inspect the last complete rows of a changed
// file, and never carry a model from an earlier process over a restart or a confirmed switch.
function createModelReporter({ agent, files, home, env, send, mask }) {
  let since = Infinity, previous, pending, sent, sending = false, reading = false, epoch = 0;
  async function flush() {
    if (sending || pending === undefined || pending === sent) return;
    sending = true;
    const value = pending;
    try { if (await send(value)) sent = value; } catch {}
    finally { sending = false; }
    if (pending !== value) void flush();
  }

  function record(model, time) {
    if (!(time >= since) || typeof model !== 'string' || !MODEL_ID.test(model) || mask(model) !== model) return;
    since = time;
    pending = model;
    void flush();
  }

  function reset(time, model = null) {
    epoch++;
    since = time;
    previous = undefined;
    pending = null;
    if (model) record(model, time);
    else void flush();
  }

  async function clawFile() {
    const id = env.AGENTHUB_OPENCLAW_AGENT_ID || 'main';
    const dir = path.join(env.OPENCLAW_STATE_DIR || path.join(home, '.openclaw'), 'agents', id, 'sessions');
    const index = path.join(dir, 'sessions.json');
    const handle = await files.open(index, 'r');
    let sessions;
    try {
      const { size } = await handle.stat();
      if (size > 1024 * 1024) return;
      const bytes = Buffer.alloc(size);
      if ((await handle.read(bytes, 0, size, 0)).bytesRead !== size) return;
      sessions = JSON.parse(bytes.toString());
    } finally { await handle.close(); }
    const key = env.AGENTHUB_OPENCLAW_SESSION_ID || 'main';
    const sid = sessions['agent:' + id + ':' + key]?.sessionId;
    if (typeof sid === 'string' && /^[a-zA-Z0-9_-]+$/.test(sid)) return path.join(dir, sid + '.jsonl');
  }

  async function check(file) {
    void flush();
    if (reading || !files || !Number.isFinite(since)) return;
    reading = true;
    const generation = epoch;
    let handle;
    try {
      if (agent === 'OpenClaw') file = await clawFile();
      if (!file || !['Claude', 'Codex', 'OpenClaw'].includes(agent)) return;
      handle = await files.open(file, 'r');
      const { size, mtimeMs } = await handle.stat();
      const mark = file + ':' + size + ':' + mtimeMs;
      if (!size || previous === mark || mtimeMs < since) return;
      const offset = Math.max(0, size - 256 * 1024);
      const bytes = Buffer.alloc(size - offset);
      const read = await handle.read(bytes, 0, bytes.length, offset);
      if (read.bytesRead !== bytes.length || generation !== epoch) return;
      previous = mark;
      const lines = bytes.toString().split('\n');
      for (let i = lines.length - 2; i >= (offset ? 1 : 0); --i) {
        let row;
        try { row = JSON.parse(lines[i]); } catch { continue; }
        const model = modelFrom(agent, row);
        if (model) { record(model, Date.parse(row.timestamp)); break; }
      }
    } catch {
      // The CLI can rotate its files during a read. Reporting must never stop the session.
    } finally {
      if (handle) await handle.close().catch(() => {});
      reading = false;
    }
  }

  return { check, reset, record };
}

module.exports = { createModelReporter, modelFrom };
