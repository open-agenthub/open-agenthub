'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createHarness, createChatHarness, requestHttp, FakeSocket, tick } = require('./common-server-harness');
const env = { AGENTHUB_CALLBACK_TOKEN: 'correct-token', AGENTHUB_STATE_PUT_URL: 'https://example.com/state' };
const headers = { 'X-Agent-Token': 'correct-token' };
const drain = h => requestHttp(h, 'POST', '/agenthub/runtime-drain', headers);

test('runtime update fails closed for terminal transports and unauthorized requests', async () => {
  const h = createHarness(env);
  assert.equal((await drain(h)).status, 409);
  assert.equal((await requestHttp(h, 'POST', '/agenthub/runtime-drain', {})).status, 401);
  assert.equal((await requestHttp(h, 'DELETE', '/agenthub/runtime-drain', {})).status, 401);
});

test('busy chat cannot drain; completed chat blocks new input until release', async () => {
  const h = createChatHarness(env);
  const socket = new FakeSocket();
  h.runtime.webSocketServer.connect(socket, '/');
  socket.emit('message', JSON.stringify({ type: 'chat', text: 'do work' }));
  assert.equal((await drain(h)).status, 409);
  await tick();
  assert.equal((await drain(h)).status, 409);
  h.children[0].emitStdout('{"type":"assistant"}\n');
  assert.equal((await drain(h)).status, 409);
  h.children[0].emitStdout('{"type":"result"}\n');
  assert.equal((await drain(h)).status, 200);
  const writes = h.children[0].stdinWrites.length;
  socket.emit('message', JSON.stringify({ type: 'chat', text: 'must wait' }));
  const fleet = await requestHttp(h, 'POST', '/agenthub/messages', headers,
    JSON.stringify({ body: 'must wait', priority: true }));
  assert.equal(fleet.status, 409);
  await tick();
  assert.equal(h.children[0].stdinWrites.length, writes);
  assert.equal((await requestHttp(h, 'DELETE', '/agenthub/runtime-drain', headers)).status, 200);
  socket.emit('message', JSON.stringify({ type: 'chat', text: 'continue' }));
  await tick();
  assert.equal(h.children[0].stdinWrites.length, writes + 1);
});

test('failed state upload refuses replacement and reopens input', async () => {
  const h = createChatHarness(env, {}, {
    execResult: (_script, file) => file === 'curl' ? { error: new Error('upload failed') } : {}
  });
  assert.equal((await drain(h)).status, 503);
  const socket = new FakeSocket();
  h.runtime.webSocketServer.connect(socket, '/');
  socket.emit('message', JSON.stringify({ type: 'chat', text: 'continue working' }));
  await tick();
  assert.equal(h.children[0].stdinWrites.length, 1);
});

test('the initial prompt counts as a turn until its structured result arrives', async () => {
  const h = createChatHarness({ ...env, AGENTHUB_PROMPT: 'initial work' }, {
    isResumeCommand: () => false
  });
  await tick();
  assert.equal((await drain(h)).status, 409);
  h.children[0].emitStdout('{"type":"result"}\n');
  assert.equal((await drain(h)).status, 200);
});

test('idle pause requires a completed terminal hook and an empty prompt', async () => {
  let clock = 10000;
  const h = createHarness(env, { turnHooks: true }, { now: () => clock });
  const socket = new FakeSocket();
  h.runtime.webSocketServer.connect(socket, '/');
  socket.emit('message', JSON.stringify({ type: 'resize', cols: 120, rows: 36 }));
  const pause = () => requestHttp(h, 'POST', '/agenthub/runtime-drain', { ...headers, 'X-Agent-Idle-Pause': '1' });
  const hook = event => requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event }), '127.0.0.1');
  assert.equal((await pause()).status, 409);
  await hook('prompt');
  clock += 30000;
  assert.equal((await pause()).status, 409);
  await hook('question');
  assert.equal((await pause()).status, 409);
  await requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event:'stop', continuing:true }), '127.0.0.1');
  clock += 3000;
  assert.equal((await pause()).status, 409);
  await hook('stop');
  clock += 3000;
  assert.equal((await drain(h)).status, 409);
  assert.equal((await pause()).status, 200);
});

test('a fleet delivery during prompt inspection keeps the session open', async () => {
  let clock = 10000;
  const entered = Promise.withResolvers();
  let finish;
  class HeldScreen extends require('@xterm/headless').Terminal {
    write(data, cb) {
      finish = () => super.write(data, cb);
      entered.resolve();
    }
  }
  const h = createHarness({ ...env, AGENTHUB_MOD_TOKEN: 'test-mod' }, { turnHooks: true },
    { now: () => clock, HeadlessTerminal: HeldScreen });
  const socket = new FakeSocket();
  h.runtime.webSocketServer.connect(socket, '/');
  socket.emit('message', JSON.stringify({ type: 'resize', cols: 120, rows: 36 }));
  for (const event of ['prompt', 'stop'])
    await requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event }), '127.0.0.1');
  clock += 3000;
  const mod = { Authorization: 'Bearer test-mod' };
  await requestHttp(h, 'POST', '/agenthub/mod/heartbeat', mod, '', '127.0.0.1');
  const pause = requestHttp(h, 'POST', '/agenthub/runtime-drain', { ...headers, 'X-Agent-Idle-Pause': '1' });
  await entered.promise;
  const message = { id: 'm', from: 'other', body: 'Continue the report', priority: false };
  const accepted = await requestHttp(h, 'POST', '/agenthub/messages', headers, JSON.stringify(message));
  finish();
  assert.equal((await pause).status, 409);
  assert.equal(JSON.parse(accepted.body).delivered, 'queued-for-mod');
  const inbox = await requestHttp(h, 'GET', '/agenthub/mod/inbox', mod, '', '127.0.0.1');
  assert.equal(JSON.parse(inbox.body).messages[0].body, message.body);
});
