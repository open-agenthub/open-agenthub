import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import net from 'node:net';

// The session can use the compatibility port only until the first protected
// browser. Closing the listener alone leaves existing WebSockets connected.
export class BrowserPort {
  #connections = new Set();
  #server;
  constructor(port = 9222, target = 9223) {
    this.port = port;
    this.target = target;
  }

  async open() {
    const server = this.#server = net.createServer(from => {
      const to = net.connect(this.target, '127.0.0.1');
      const close = () => {
        from.destroy();
        to.destroy();
        this.#connections.delete(close);
      };
      this.#connections.add(close);
      for (const socket of [from, to]) {
        socket.on('error', close);
        socket.on('close', close);
      }
      from.pipe(to).pipe(from);
    });
    server.listen(this.port, '0.0.0.0');
    await once(server, 'listening');
    this.port = server.address().port;
  }

  async close() {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    const closed = once(server, 'close');
    server.close();
    for (const close of this.#connections) close();
    await closed;
  }
}

// A fresh profile deliberately has no old tabs, workers or site storage.
// The supervisor transfers cookies separately after Chromium has started.
export class BrowserProcess {
  constructor(command, args, directory, onExit) {
    Object.assign(this, { command, args, directory, onExit });
  }

  // This empty directory belongs to the pod, outside all Chromium profiles.
  // Removing a grant cannot change the mode of a browser already in use.
  async restricted() {
    try { await access(join(this.directory, 'supervisor-only')); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }

  async restrict() {
    await mkdir(join(this.directory, 'supervisor-only'), { recursive: true });
  }

  async start() {
    // Keep the data path short: Chromium creates its SingletonSocket under TMPDIR
    // and the complete Unix socket path must fit the platform limit.
    this.profile = await mkdtemp(join(this.directory, 'profile-'));
    // Chromium and its libraries also load settings outside the user data directory.
    // Keep all of them under the same disposable root, including temporary files.
    const env = { ...process.env };
    for (const [key, name] of Object.entries({
      HOME: 'home', XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data',
      XDG_CACHE_HOME: 'cache', XDG_RUNTIME_DIR: 'run', TMPDIR: 'tmp'
    })) {
      env[key] = join(this.profile, name);
      await mkdir(env[key], { mode: 0o700 });
    }
    delete env.AGENTHUB_BROWSER_LEASE_TOKEN;
    const child = this.child = spawn(this.command, [
      ...this.args, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9223',
      '--user-data-dir=' + join(this.profile, 'chromium'), 'about:blank'
    ], { env, stdio: 'ignore' });
    child.once('exit', () => { if (this.child === child) this.onExit(); });
    await once(child, 'spawn');
  }

  async stop() {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
      try { await exited; } finally { clearTimeout(timer); }
    }
    await rm(this.profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
