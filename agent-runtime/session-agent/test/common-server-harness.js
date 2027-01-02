'use strict';

// The fake transport every common-server test runs against: PTY, child process, sockets, HTTP,
// timers and the hub, all recorded. Shared by common-server.test.js and the message-route tests.

const path = require('node:path');
const { Readable } = require('node:stream');

const commonDir = path.join(__dirname, '..', '..', 'common');
const { createCommonServer } = require('../../common/server');

class FakeTerminal {
  constructor() {
    this.dataHandlers = [];
    this.exitHandlers = [];
    this.writes = [];
    this.resizes = [];
    this.killed = false;
  }

  onData(handler) { this.dataHandlers.push(handler); }
  onExit(handler) { this.exitHandlers.push(handler); }
  write(data) { this.writes.push(data); }
  resize(cols, rows) { this.resizes.push([cols, rows]); }
  kill() { this.killed = true; }
  emitData(data) { for (const handler of this.dataHandlers) handler(data); }
  emitExit(event) { for (const handler of this.exitHandlers) handler(event); }
}

class FakeChildProcess {
  constructor() {
    this.stdinWrites = [];
    this.stdoutHandlers = [];
    this.stderrHandlers = [];
    this.handlers = {};
    this.killed = false;
    this.stdin = { write: (data, callback) => {
      this.stdinWrites.push(data);
      if (callback) queueMicrotask(() => callback(null));
      return true;
    }, on() {}, end: () => { this.stdinEnded = true; } };
    this.stdout = { on: (event, handler) => { if (event === 'data') this.stdoutHandlers.push(handler); } };
    this.stderr = { on: (event, handler) => { if (event === 'data') this.stderrHandlers.push(handler); } };
  }

  on(event, handler) { this.handlers[event] = handler; }
  kill() { this.killed = true; }
  emitStdout(text) { for (const handler of this.stdoutHandlers) handler(Buffer.from(text)); }
  emitStderr(text) { for (const handler of this.stderrHandlers) handler(Buffer.from(text)); }
  emitExit(code, signal) { if (this.handlers.exit) this.handlers.exit(code, signal); }
}

class FakeSocket {
  constructor() {
    this.OPEN = 1;
    this.readyState = 1;
    this.handlers = {};
    this.sent = [];
    this.closed = [];
  }

  on(event, handler) { this.handlers[event] = handler; }
  send(data) { this.sent.push(data); }
  close(code) { this.closed.push(code); }
  emit(event, data) { if (this.handlers[event]) this.handlers[event](data); }
}

function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

// Turns the event loop until `done` holds. The limit is real time: a busy machine needs more turns (#1039).
async function until(done, what, step = () => {}) {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('Gave up after 10 seconds: ' + what);
    await step();
    await tick();
  }
}

function createHarness(environment = {}, driverOverrides = {}, harnessOptions = {}) {
  const terminals = [];
  const spawns = [];
  const children = [];
  const pipeSpawns = [];
  const requests = [];
  const commands = [];
  const pendingExec = [];
  const signals = {};
  const writes = [];
  const renames = [];
  const intervals = [];
  const exits = [];
  const gitInstalls = [];

  const fileCalls = [];
  class FakeWebSocketServer {
    constructor(options) {
      this.options = options;
      this.handlers = {};
    }
    on(event, handler) { this.handlers[event] = handler; }
    connect(socket, url) { this.handlers.connection(socket, { url }); }
  }

  class FakeHttpServer {
    constructor(handler) { this.handler = handler; this.port = null; }
    listen(port) { this.port = port; }
    request(request, response) { return this.handler(request, response); }
  }

  const http = {
    createServer(handler) { return new FakeHttpServer(handler); }
  };

  const materializer = {
    calls: [],
    materializeResult: [],
    async materialize(ids) { this.calls.push(ids); return this.materializeResult; }
  };

  const driver = {
    name: 'Test',
    stateDir: '.test-agent',
    authFilename: 'auth.json',
    attachmentCapabilities: Object.freeze({
      nativeImages: false, localImagePaths: true, mcpImages: true }),
    prepare() {},
    buildCommand: (_env, allowResume) => ({ cmd: 'test-agent', args: allowResume ? ['resume'] : ['fresh'] }),
    isResumeCommand: command => command.args.includes('resume'),
    isMissingResume: () => false,
    ...driverOverrides
  };
  const exists = new Set(['/workspace/repo']);
  const processLike = {
    env: {},
    on(signal, handler) { signals[signal] = handler; },
    exit(code) { exits.push(code); },
    kill: harnessOptions.kill
  };
  const runtime = createCommonServer({
    env: {
      AGENTHUB_PORT: '8123',
      AGENTHUB_MODE: 'interactive',
      AGENTHUB_HAS_REPO: '1',
      AGENTHUB_WORKDIR: '/workspace/repo',
      HOME: '/home/agent',
      ...environment
    },
    driver,
    dependencies: {
      modelCatalog: harnessOptions.modelCatalog,
      pty: {
        spawn(cmd, args, options) {
          const terminal = new FakeTerminal();
          terminals.push(terminal);
          spawns.push({ cmd, args, options });
          return terminal;
        }
      },
      spawn(cmd, args, options) {
        const child = harnessOptions.createChild?.() ?? new FakeChildProcess();
        children.push(child);
        pipeSpawns.push({ cmd, args, options });
        return child;
      },
      WebSocketServer: FakeWebSocketServer,
      execFile(file, args, options, callback) {
        if (typeof options === 'function') { callback = options; options = undefined; }
        commands.push(options ? { file, args, options } : { file, args });
        if (harnessOptions.deferExec) return void pendingExec.push(callback);
        const result = harnessOptions.execResult?.(args[1], file) ?? {};
        callback(result.error, result.stdout);
      },
      fs: {
        mkdtempSync(prefix) { return harnessOptions.mkdtempSync?.(prefix) ?? prefix + 'proof'; },
        rmSync(file, options) { harnessOptions.rmSync?.(file, options); },
        existsSync(file) { return exists.has(file); },
        writeFileSync(file, data) { writes.push({ file, data }); },
        appendFileSync(file, data) {
          writes.push({ file, data });
          if (harnessOptions.files) harnessOptions.files[file] = (harnessOptions.files[file] || '') + data;
        },
        mkdirSync() {},
        renameSync(from, to) { renames.push({ from, to }); },
        readFileSync(file) {
          if (harnessOptions.files && file in harnessOptions.files) return harnessOptions.files[file];
          throw Object.assign(new Error('ENOENT: ' + file), { code: 'ENOENT' });
        },
        readdirSync(dir) {
          const names = Object.keys(harnessOptions.files || {})
            .filter(file => path.dirname(file) === dir).map(file => path.basename(file));
          if (names.length === 0) throw Object.assign(new Error('ENOENT: ' + dir), { code: 'ENOENT' });
          return names;
        },
        statSync(file) {
          if (harnessOptions.files && file in harnessOptions.files) {
            return { uid: process.getuid?.(), size: Buffer.byteLength(harnessOptions.files[file]), mtimeMs: harnessOptions.mtimeMs || 1 };
          }
          throw Object.assign(new Error('ENOENT: ' + file), { code: 'ENOENT' });
        },
        openSync(file) {
          if (harnessOptions.files && file in harnessOptions.files) return file;
          throw Object.assign(new Error('ENOENT: ' + file), { code: 'ENOENT' });
        },
        fstatSync(fd) {
          return { size: Buffer.byteLength(harnessOptions.files[fd]), mtimeMs: harnessOptions.mtimeMs || 1 };
        },
        readSync(fd, buffer, offset, length, position) {
          return Buffer.from(harnessOptions.files[fd]).copy(buffer, offset, position, position + length);
        },
        closeSync() {}
      },
      fetch(url, options = {}) {
        requests.push({ url, options });
        return Promise.resolve(
          harnessOptions.fetchResponse?.(url, options) ?? { ok: true, text: async () => '' });
      },
      http,
      fileStore: {
        async put(id, name, readable, maxBytes) {
          const chunks = [];
          for await (const chunk of readable) chunks.push(chunk);
          fileCalls.push({ method: 'PUT', id, name, maxBytes, body: Buffer.concat(chunks).toString() });
          return { id, name, size: Buffer.concat(chunks).length };
        },
        async head(id) { fileCalls.push({ method: 'HEAD', id }); return null; },
        async open(id, range) {
          fileCalls.push(range ? { method: 'GET', id, range } : { method: 'GET', id });
          return harnessOptions.openFile?.(id, range) ?? null;
        },
        async remove(id) { fileCalls.push({ method: 'DELETE', id }); }
      },
      process: processLike,
      setInterval(callback, ms) { intervals.push({ callback, ms }); return intervals.length; },
      clearInterval() {},
      // The session agent's own dependency, resolved from its node_modules in the image.
      HeadlessTerminal: harnessOptions.HeadlessTerminal || require('@xterm/headless').Terminal,
      attachmentMaterializer: materializer,
      pullSkills: harnessOptions.pullSkills,
      // Recorded, never the real installer: that one runs git against the HOME it is given.
      installGitIdentity: harnessOptions.installGitIdentity || (payload => gitInstalls.push(payload)),
      setTimeout(callback, ms) {
        if (harnessOptions.setTimeout) return harnessOptions.setTimeout(callback, ms);
        callback();
        return 1;
      },
      now: harnessOptions.now || (() => { let value = 1000; return () => value += 100; })()
    }
  });

  return { runtime, driver, terminals, spawns, children, pipeSpawns, requests, commands, writes, renames, intervals, exits, fileCalls, materializer, pendingExec, signals, gitInstalls };
}

function requestHttp(harness, method, url, headers = {}, body = '', remoteAddress = '10.0.0.9') {
  const request = Readable.from(body ? [Buffer.from(body)] : []);
  request.method = method;
  request.url = url;
  request.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  request.socket = { remoteAddress };
  return new Promise((resolve, reject) => {
    const chunks = [];
    const response = {
      statusCode: 200,
      headers: {},
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
      write(chunk) { chunks.push(Buffer.from(chunk)); },
      end(chunk) {
        if (chunk) chunks.push(Buffer.from(chunk));
        resolve({ status: this.statusCode, headers: this.headers, body: Buffer.concat(chunks).toString() });
      }
    };
    Promise.resolve(harness.runtime.httpServer.request(request, response)).catch(reject);
  });
}

function createChatHarness(environment = {}, driverOverrides = {}, harnessOptions = {}) {
  return createHarness(environment, {
    buildCommand: (_env, allowResume) =>
      ({ cmd: 'test-agent', args: allowResume ? ['resume'] : ['fresh'], pipe: true }),
    ...driverOverrides
  }, harnessOptions);
}

module.exports = { FakeTerminal, FakeChildProcess, FakeSocket, tick, until, createHarness, requestHttp, createChatHarness, commonDir };
