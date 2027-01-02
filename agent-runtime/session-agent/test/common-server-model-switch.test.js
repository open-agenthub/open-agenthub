'use strict';

// POST /agenthub/model (#478): the session agent types the CLI's own model command at a safe
// point and answers only once the CLI confirmed it. The CLI is a fake terminal that prints what
// the pinned CLIs print (docs/design/live-model-switch.md).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createHarness, requestHttp, FakeSocket } = require('./common-server-harness');
const codex = require('../../codex/driver');
const claude = require('../../claude/driver');

const headers = { 'X-Agent-Token': 'correct-token', 'Content-Type': 'application/json' };
const turnHeaders = headers;

// A clock that moves on every read, and real but short timers: the switch polls the screen and
// gives up after its timeout, which has to come in a test's lifetime.
function switchHarness(driver, { environment = {}, answer, modelCatalog } = {}) {
  let clock = 100_000;
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token', ...environment },
    { turnHooks: true, modelSwitch: driver.modelSwitch, ...(driver.extra || {}) }, {
      modelCatalog,
      now: () => (clock += 50),
      setTimeout: (callback, ms) => setTimeout(callback, ms >= 5_000 ? 1_000 : Math.min(ms, 5))
    });
  const terminal = harness.terminals[0];
  let typed = '';
  const writes = [];
  terminal.write = data => {
    writes.push(data);
    typed += data;
    if (data === '\r' && answer) {
      const line = typed;
      typed = '';
      const reply = answer(line);
      if (reply) setTimeout(() => terminal.emitData(reply), 10);
    }
  };
  return { harness, terminal, writes, advance: ms => { clock += ms; } };
}

const post = (harness, body, extra = headers) =>
  requestHttp(harness, 'POST', '/agenthub/model', extra, typeof body === 'string' ? body : JSON.stringify(body));
const turn = (harness, event) =>
  requestHttp(harness, 'POST', '/agenthub/turn', turnHeaders, JSON.stringify({ event }), '127.0.0.1');

test('a confirmed Codex switch answers with the model and the CLI\'s own line', async () => {
  const { harness, writes } = switchHarness(codex, {
    answer: line => line.startsWith('/model gpt-6-luna') ? '\r\n• Model changed to gpt-6-luna medium for this session only\r\n' : null
  });

  const response = await post(harness, { model: 'gpt-6-luna' });

  assert.equal(response.status, 200, response.body);
  assert.deepEqual(JSON.parse(response.body), {
    model: 'gpt-6-luna', confirmation: '• Model changed to gpt-6-luna medium for this session only' });
  assert.deepEqual(writes, ['/model gpt-6-luna', '\r']);
});

test('Claude Code\'s "Switch model?" dialog is answered once, then its confirmation counts', async () => {
  const { harness, writes } = switchHarness(claude, {
    answer: line => line.startsWith('/model ')
      ? '\r\n   Switch model?\r\n   ❯ 1. Yes, switch to Sonnet 5.5\r\n     2. No, go back\r\n'
      : line === '\r' ? '\x1b[2J\x1b[H  ⎿  Set model to Sonnet 5.5 and saved as your default for new sessions\r\n' : null
  });

  const response = await post(harness, { model: 'claude-sonnet-5-5' });

  assert.equal(response.status, 200, response.body);
  assert.match(JSON.parse(response.body).confirmation, /^⎿\s+Set model to Sonnet 5\.5/);
  assert.deepEqual(writes, ['/model claude-sonnet-5-5', '\r', '\r']);
});

test('a refusal from the CLI is reported as such, with its line', async () => {
  const { harness } = switchHarness(codex, {
    answer: () => "\r\n■ Model 'mock-b' is unavailable. Use /model to see available models.\r\n"
  });

  const response = await post(harness, { model: 'mock-b' });

  assert.equal(response.status, 422);
  assert.deepEqual(JSON.parse(response.body), {
    error: 'model_refused', detail: "■ Model 'mock-b' is unavailable. Use /model to see available models." });
});

test('a confirmation already in the scrollback from an earlier switch does not count again', async () => {
  const { harness, terminal, advance } = switchHarness(codex, { answer: () => null });
  terminal.emitData('• Model changed to gpt-6-luna medium for this session only\r\n');
  await new Promise(resolve => setTimeout(resolve, 20));
  // Past the quiet period after that output, which the switch otherwise waits out as a turn.
  advance(2_000);

  const response = await post(harness, { model: 'gpt-6-luna' });

  assert.equal(response.status, 504);
  assert.deepEqual(JSON.parse(response.body), { error: 'model_switch_not_confirmed' });
});

test('nothing is typed while a turn runs or a question or approval is open', async () => {
  for (const [event, reason] of [['prompt', 'turn_running'], ['question', 'question_open'], ['permission', 'approval_open']]) {
    const { harness, writes } = switchHarness(codex, { answer: () => 'unexpected' });
    assert.equal((await turn(harness, event)).status, 200);

    const response = await post(harness, { model: 'gpt-6-luna' });

    assert.equal(response.status, 409, event);
    assert.equal(JSON.parse(response.body).error, reason);
    assert.deepEqual(writes, [], event);
  }
});

test('a draft typed into the terminal since the last prompt blocks the switch', async () => {
  const { harness, writes } = switchHarness(codex, { answer: () => null });
  // The person's own keys arrive over the terminal socket, as the Workspace sends them.
  const { FakeSocket } = require('./common-server-harness');
  const socket = new FakeSocket();
  harness.runtime.webSocketServer.connect(socket, '/');
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: 'half a sentence' })));

  const response = await post(harness, { model: 'gpt-6-luna' });

  assert.equal(response.status, 409);
  assert.equal(JSON.parse(response.body).error, 'draft_in_prompt');
  assert.deepEqual(writes.filter(data => data.startsWith('/model')), []);
});

test('ids that are not model ids, foreign fields and wrong tokens are refused before anything is typed', async () => {
  const { harness, writes } = switchHarness(codex, { answer: () => null });
  const cases = [
    [{ model: 'gpt 6' }, 400], [{ model: '-c' }, 400], [{ model: 'gpt\r/quit' }, 400], [{ model: 'x'.repeat(201) }, 400],
    [{ model: 'gpt-6', extra: 1 }, 400], ['not json', 400], [{}, 400]
  ];
  for (const [body, status] of cases) assert.equal((await post(harness, body)).status, status, JSON.stringify(body));
  assert.equal((await post(harness, { model: 'gpt-6' }, { ...headers, 'X-Agent-Token': 'nope' })).status, 401);
  assert.equal((await requestHttp(harness, 'GET', '/agenthub/model', headers)).status, 405);
  assert.deepEqual(writes, []);
});

test('a runtime without a switch, and a non-interactive run, say so', async () => {
  const none = switchHarness({ modelSwitch: undefined });
  assert.equal((await post(none.harness, { model: 'gpt-6' })).status, 400);
  const autonomous = switchHarness(codex, { environment: { AGENTHUB_MODE: 'autonomous' } });
  assert.deepEqual(JSON.parse((await post(autonomous.harness, { model: 'gpt-6' })).body), { error: 'model_switch_unsupported' });
});

test('a second switch while one waits for its confirmation is refused', async () => {
  let release;
  const { harness } = switchHarness(codex, {
    answer: () => { release = () => '\r\n• Model changed to gpt-6-luna medium\r\n'; return null; }
  });
  const first = post(harness, { model: 'gpt-6-luna' });
  await new Promise(resolve => setTimeout(resolve, 400));

  const second = await post(harness, { model: 'gpt-6-sol' });
  assert.equal(second.status, 409);
  assert.equal(JSON.parse(second.body).error, 'model_switch_pending');

  harness.terminals[0].emitData(release());
  assert.equal((await first).status, 200);
});

test('a submitted line, a cleared box, keys and dialog answers leave no draft behind', async () => {
  const { FakeSocket } = require('./common-server-harness');
  for (const keys of [['half a sentence', '\r'], ['\x1b[200~/compact\x1b[201~', '\r'], ['some text', '\x15'], ['\x1b[A', '\x1b']]) {
    // The fake terminal sees the person's keys too; the command is what follows them.
    const { harness } = switchHarness(codex, {
      answer: line => line.includes('/model gpt-6-luna') ? '\r\n• Model changed to gpt-6-luna medium\r\n' : null
    });
    const socket = new FakeSocket();
    harness.runtime.webSocketServer.connect(socket, '/');
    for (const data of keys) socket.emit('message', Buffer.from(JSON.stringify({ type: 'input', data })));

    const response = await post(harness, { model: 'gpt-6-luna' });
    assert.equal(response.status, 200, JSON.stringify(keys) + ' ' + response.body);
  }
  // Typed while a question waits for its answer: that is the answer, not a draft. The turn the
  // answer continues still blocks until it ends.
  const { harness } = switchHarness(codex, { answer: () => '\r\n• Model changed to gpt-6-luna medium\r\n' });
  const socket = new FakeSocket();
  harness.runtime.webSocketServer.connect(socket, '/');
  await turn(harness, 'question');
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: 'my answer' })));
  await turn(harness, 'stop');
  assert.equal((await post(harness, { model: 'gpt-6-luna' })).status, 200);
});

test('after a confirmed switch, an agent restart inside the pod starts on the new model', async () => {
  // Claude: the CLI child's ANTHROPIC_MODEL; every driver: AGENTHUB_MODEL_NAME, which buildCommand reads.
  // The restart is the resume fallback: the CLI says its conversation is gone and exits.
  const restarting = { modelSwitch: claude.modelSwitch, extra: { isResumeCommand: () => true, isMissingResume: () => true } };
  const { harness } = switchHarness(restarting, {
    answer: line => line.includes('/model claude-sonnet-5-5') ? '\r\n  ⎿  Set model to Sonnet 5.5\r\n' : null
  });
  assert.equal((await post(harness, { model: 'claude-sonnet-5-5' })).status, 200);
  harness.terminals[0].emitExit({ exitCode: 1 });
  for (let i = 0; i < 50 && harness.spawns.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 20));
  const restarted = harness.spawns.at(-1);
  assert.equal(harness.spawns.length, 2);
  assert.equal(restarted.options.env.ANTHROPIC_MODEL, 'claude-sonnet-5-5');
  assert.equal(restarted.options.env.AGENTHUB_MODEL_NAME, 'claude-sonnet-5-5');
});

test('a refused or unconfirmed switch leaves what a restart starts on alone', async () => {
  const restarting = { modelSwitch: codex.modelSwitch, extra: { isResumeCommand: () => true, isMissingResume: () => true } };
  const { harness } = switchHarness(restarting, { environment: { AGENTHUB_MODEL_NAME: 'gpt-6.1-sol' },
    answer: () => "\r\n■ Model 'mock-b' is unavailable.\r\n" });
  assert.equal((await post(harness, { model: 'mock-b' })).status, 422);
  harness.terminals[0].emitExit({ exitCode: 1 });
  for (let i = 0; i < 50 && harness.spawns.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(harness.spawns.at(-1).options.env.AGENTHUB_MODEL_NAME, 'gpt-6.1-sol');
});

for (const confirm of [true, false]) {
  test('a phone picker restores the latest client size after ' + (confirm ? 'confirmation' : 'timeout'), async () => {
    const { harness, terminal, writes } = switchHarness({ ...claude, extra: { name: 'Claude' } }, {
      modelCatalog: { get: () => ({ models: [{ id: 'opus', label: 'Opus', capabilities: { reasoningEfforts: ['high'] } }] }) },
      answer: () => '\x1b[2J\x1b[HSelect model\r\n❯ 2. Opus ✔\r\n◐ High effort ←/→ to adjust\r\ns to use this session only · esc to cancel'
    });
    const socket = new FakeSocket();
    harness.runtime.webSocketServer.connect(socket, '/');
    const send = message => socket.emit('message', JSON.stringify(message));
    send({ type: 'resize', cols: 40, rows: 7 });
    const resize = terminal.resize.bind(terminal);
    terminal.resize = (cols, rows) => {
      resize(cols, rows);
      if (!confirm && cols === 80)
        terminal.emitData('⎿ Set model to Opus 5.6 for this session only with high effort\r\n');
    };
    const desktop = new FakeSocket();
    harness.runtime.webSocketServer.connect(desktop, '/');
    desktop.emit('message', JSON.stringify({ type: 'resize', cols: 160, rows: 40 }));
    const write = terminal.write;
    terminal.write = data => {
      write(data);
      if (data !== 's') return;
      if (confirm) send({ type: 'resize', cols: 44, rows: 32 });
      else send({ type: 'terminal-hidden' });
      send({ type: 'input', data: 'later' });
      assert.deepEqual(terminal.resizes.at(-1), [80, 24]);
      assert.ok(!writes.includes('later'));
      if (confirm) terminal.emitData('\x1b[2J\x1b[H⎿ Set model to Opus 5.6 for this session only with high effort');
    };
    const response = await post(harness, { model: 'opus', effort: 'high' });
    assert.equal(response.status, confirm ? 200 : 504, response.body);
    assert.deepEqual(terminal.resizes, [[40, 7], [80, 24], confirm ? [44, 32] : [160, 40]]);
    if (!confirm) assert.ok(writes.includes('\x1b'));
  });
}

for (const action of ['stop', 'exit', 'resize failure', 'account switch']) {
  test('phone picker releases its grid on ' + action, async () => {
    const { harness, terminal, writes } = switchHarness({ ...claude, extra: { name: 'Claude' } });
    const socket = new FakeSocket();
    harness.runtime.webSocketServer.connect(socket, '/');
    socket.emit('message', JSON.stringify({ type: 'resize', cols: 40, rows: 7 }));
    const resize = terminal.resize.bind(terminal);
    let account;
    terminal.resize = (cols, rows) => {
      resize(cols, rows);
      if (cols !== 80) return;
      if (action === 'resize failure') throw new Error('resize unavailable');
      if (action === 'stop') harness.signals.SIGTERM();
      if (action === 'exit') terminal.emitExit({ exitCode: 0 });
      if (action === 'account switch') {
        account = requestHttp(harness, 'PUT', '/agenthub/credentials',
          { ...headers, 'X-Agent-Provider': 'Claude', 'Content-Length': '7' }, '{"a":1}');
      }
    };
    const result = await post(harness, { model: 'opus', effort: 'high' });
    if (account) assert.equal((await account).status, 202);
    assert.equal(result.status, 409, result.body);
    assert.deepEqual(writes, []);
    assert.deepEqual(terminal.resizes, [[40, 7], [80, 24], [40, 7]]);
  });
}
