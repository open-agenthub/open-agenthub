'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/headless');
const { waitForExport } = require('./sign-in-test-wait');
const { createHarness, FakeSocket, tick } = require('./common-server-harness');

// Distinguish the sign-in reader from the disposable screen built for each process.
class ProcessScreen extends Terminal {}

for (const files of [true, false]) {
  test('sign-in reader takes the terminal size ' + (files ? 'after waiting for files' : 'on the next spawn after exit'), async t => {
    const resize = t.mock.method(Terminal.prototype, 'resize');
    const file = { id: 'a'.repeat(32), name: 'notes.txt', size: 12 };
    const h = createHarness({
      AGENTHUB_CALLBACK_URL: 'https://example.com/session', AGENTHUB_CALLBACK_TOKEN: 'fixture',
      AGENTHUB_WAIT_FOR_FILES: files ? '1' : '0'
    }, { isMissingResume: () => true }, {
      HeadlessTerminal: ProcessScreen,
      setTimeout() {},
      fetchResponse(url, options) {
        if (url.endsWith('/start-files')) return options.method === 'GET'
          ? Response.json({ revision: 'r', files: [file] }) : { status: 204 };
      }
    });
    h.materializer.materializeResult = [{ ...file, localPath: '/files/notes.txt' }];
    const socket = new FakeSocket();
    h.runtime.webSocketServer.connect(socket, '/');
    socket.emit('message', JSON.stringify({ type: 'resize', cols: 44, rows: 13 }));
    if (files) assert.equal(h.spawns.length, 0);
    else {
      await tick();
      resize.mock.resetCalls();
      h.terminals[0].emitExit({ exitCode: 1 });
    }
    await tick();
    assert.equal(h.spawns.length, files ? 1 : 2);
    const { cols, rows } = h.spawns.at(-1).options;
    assert.deepEqual([cols, rows], [44, 13]);
    await waitForExport(() => resize.mock.calls.some(call => !(call.this instanceof ProcessScreen)));
    const reader = resize.mock.calls.find(call => !(call.this instanceof ProcessScreen))?.this;
    assert.deepEqual(reader && [reader.cols, reader.rows], [cols, rows]);
  });
}
