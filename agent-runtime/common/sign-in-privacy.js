'use strict';
const { detectSignIn, signInFinished } = require('./cli-sign-in');

// Export a separate buffer: whole auth screens are omitted so wrapped URLs, partial codes,
// and redraws cannot slip into an upload between terminal writes.
function createSignInPrivacy({ Terminal, maxBuffer = 1_000_000 } = {}) {
  // Images install modules beside common/; source checkouts install them in session-agent/.
  Terminal ||= require(require.resolve('@xterm/headless', {
    paths: [__dirname, require('node:path').join(__dirname, '..', 'session-agent')]
  })).Terminal;
  const terminal = new Terminal({ cols: 120, rows: 32, allowProposedApi: true, scrollback: 0 });
  const secrets = new Set();
  let exported = '', active = false, observed = false, input = '';
  let revision = 0;
  let awaitingInput = false;
  let pending = Promise.resolve();
  let queued = 0;
  function remember(value) {
    if (typeof value === 'string' && value.length >= 4) {
      if (!secrets.has(value)) revision += 1;
      secrets.add(value);
      secrets.add(JSON.stringify(value).slice(1, -1));
    }
  }
  function turn(event) {
    // A native hook or structured result is independent of terminal wording. Discard
    // stale dialog rows before the next write, but retain every observed secret.
    queued += 1;
    pending = pending.then(() => {
      // A late Stop can belong to a turn that preceded /login. Keep protecting
      // the dialog even across blank redraws until the actual composer returns.
      if (active && (!awaitingInput || event === 'prompt')) {
        active = false; awaitingInput = false; input = ''; terminal.reset();
      }
      queued -= 1;
    });
  }
  function feed(data, structured = false) {
    queued += 1;
    pending = pending.then(() => new Promise(resolve => terminal.write(data, () => {
      const buffer = terminal.buffer.active;
      const rows = Array.from({ length: terminal.rows }, (_, y) => buffer.getLine(buffer.baseY + y)?.translateToString(true) || '');
      const signIn = !structured && detectSignIn(rows);
      // A discussion of a login command in a long-lived session is not a dialog.
      const intro = !structured && rows.some(row => /^[\s│┃┌◇◆]*(?:Select login method:|Opening browser to sign in|Starting login process|Follow these steps to sign in|Add credential|Token provider)[. …:│┃]*$/u.test(row));
      const wasActive = active;
      // TUIs clear and redraw a dialog in separate writes, especially after a resize. A blank
      // intermediate frame is not the end of sign-in: release only at a real CLI prompt.
      const ready = signInFinished(rows);
      active = Boolean(signIn || (!ready && (intro || wasActive)));
      if (active) {
        if (!wasActive) revision += 1;
        if (!structured && rows.some(row => /^[\s│┃◇◆]*[>❯]?\s*(?:Paste code here if prompted\s*>|(?:\d+[.)]\s*)?Enter this one-time code|Enter code:|Waiting for (?:browser authentication|authorization)|Enter your API key|Paste .*setup-token)/i.test(row)))
          awaitingInput = true;
        observed = true;
        if (signIn?.url) {
          remember(signIn.url);
          try {
            const address = new URL(signIn.url);
            for (const [key, value] of address.searchParams) {
              // The authorization screen uses code=true as a public mode flag, not a returned code.
              if (key === 'code' && /^true$/i.test(value) && address.pathname.endsWith('/authorize')) continue;
              if (/^(state|code_challenge|code|device_code|user_code|ticket|token|challenge|nonce)$/i.test(key)) remember(value);
            }
          } catch {}
        }
        if (signIn?.code) {
          remember(signIn.code);
          for (const row of rows) {
            const fragment = row.trim();
            if (/^[A-Z0-9-]+$/.test(fragment) && signIn.code.includes(fragment)) remember(fragment);
          }
        }
        let continuation = false;
        for (const row of rows) {
          const match = /https?:\/\/\S+/.exec(row);
          if (match) { remember(match[0]); continuation = true; }
          else if (continuation && /^\S+$/.test(row.trim())) {
            // Short alphabetic path fragments are not standalone authorization values. Actual
            // query values and device codes are captured above without this fragment filter.
            const fragment = row.trim();
            const publicRoute = fragment.length <= 6 && /^[A-Za-z]+$/.test(fragment);
            if (!publicRoute) remember(fragment);
          }
          else continuation = false;
        }
      }
      if (wasActive && !active) { input = ''; awaitingInput = false; }
      if (active || wasActive) {
        if (!wasActive) exported += '\r\n[Sign-in terminal output omitted]\r\n';
      } else exported += data;
      exported = exported.slice(-maxBuffer);
      queued -= 1;
      resolve();
    })));
  }
  function personInput(data) {
    if (!active) return;
    awaitingInput = true;
    const value = data.replace(/\x1b\[20[01]~/g, '');
    // Capture the whole paste before the CLI can echo it or write a transcript entry.
    if (data.startsWith('\x1b[200~')) remember(value);
    for (const character of value) {
      if (character === '\r' || character === '\n') { remember(input); input = ''; }
      else if (character === '\x7f' || character === '\b') input = input.slice(0, -1);
      else if (character >= ' ' && character !== '\x7f') input = (input + character).slice(-8192);
    }
  }
  function mask(text) {
    if (typeof text !== 'string' || !observed) return text;
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) text = text.split(secret).join('[sign-in data removed]');
    return text;
  }
  // Native diagnostics can contain authorization data too. Withhold an archive that contains
  // it rather than modifying the CLI's originals and corrupting its resume state.
  function scan(root, fs, excludes, found, optional = false) {
    const needles = [...secrets].map(value => Buffer.from(value));
    const overlap = Math.max(1, ...needles.map(value => value.length));
    function visit(file) {
      const relative = require('node:path').relative(require('node:path').dirname(root), file).split(require('node:path').sep).join('/');
      const excluded = excludes.some(pattern => {
        const expression = pattern.split('*').map(part => part.replaceAll('.', '[.]')).join('.*');
        return new RegExp('^' + expression + '(?:/|$)').test(relative);
      });
      if (excluded) return true;
      let fd;
      try {
        // Open first: validating a pathname before opening leaves a replacement window.
        // No-follow and nonblocking also keep symlinks and FIFOs from redirecting or stalling a scan.
        const flags = require('node:fs').constants;
        fd = fs.openSync(file, flags.O_RDONLY | (flags.O_NOFOLLOW || 0) | (flags.O_NONBLOCK || 0));
        const opened = fs.fstatSync(fd);
        if (opened.isDirectory()) {
          if (!fs.readdirSync(file).every(name => visit(require('node:path').join(file, name)))) return false;
        } else if (opened.isFile()) {
          const chunk = Buffer.alloc(64 * 1024);
          let tail = Buffer.alloc(0), count;
          while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
            const data = Buffer.concat([tail, chunk.subarray(0, count)]);
            for (const needle of needles) if (data.includes(needle)) found.add(needle.toString());
            tail = data.subarray(Math.max(0, data.length - overlap));
          }
        } else return true;
        const after = fs.fstatSync(fd), named = fs.lstatSync(file);
        return named.dev === opened.dev && named.ino === opened.ino &&
          after.size === opened.size && after.mtimeMs === opened.mtimeMs && after.ctimeMs === opened.ctimeMs;
      } catch (error) {
        return (error.code === 'ELOOP' && file !== root) || (optional && file === root && error.code === 'ENOENT');
      } finally { if (fd !== undefined) fs.closeSync(fd); }
    }
    return visit(root);
  }
  function archiveSafe(root, fs = require('node:fs'), excludes = []) {
    if (active) return false;
    if (!secrets.size) return true;
    const found = new Set();
    return scan(root, fs, excludes, found) && found.size === 0;
  }
  // Time alone cannot establish that an authorization value is safe to forget. Native history
  // can outlive its login screen; keep each value until every possible export source is clean.
  function releaseAbsent(sources, texts = [], fs = require('node:fs')) {
    if (active || !secrets.size) return 0;
    const found = new Set();
    const buffer = terminal.buffer.active;
    const screen = Array.from({ length: terminal.rows }, (_, y) => buffer.getLine(buffer.baseY + y)?.translateToString(true) || '').join('\n');
    for (const text of [exported, input, screen, ...texts]) {
      for (const value of secrets) if (String(text || '').includes(value)) found.add(value);
    }
    for (const { root, excludes = [] } of sources) {
      if (!scan(root, fs, excludes, found, true)) return 0;
    }
    let released = 0;
    for (const value of secrets) if (!found.has(value)) { secrets.delete(value); released += 1; }
    return released;
  }
  return { feed, turn, personInput, mask, archiveSafe, releaseAbsent, retained: () => secrets.size, flush: () => queued ? pending : null,
    scrollback: () => mask(exported), active: () => active, observed: () => observed, revision: () => revision,
    resize: (cols, rows) => { pending = pending.then(() => terminal.resize(cols, rows)); },
    dispose: () => { void pending.then(() => terminal.dispose()); } };
}
module.exports = { createSignInPrivacy };
