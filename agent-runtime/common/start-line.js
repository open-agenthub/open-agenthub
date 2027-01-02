'use strict';

const path = require('node:path');

// The pod log is often kept and read elsewhere than the conversation, so the line about a start names the program and
// its options, and of a text only its length. Only what stands here is written out: an argument nobody has thought of
// shows its length too, instead of appearing in a log unnoticed.
// Not decided by the look of an argument: a task can read "--resume" or be a single word.
const WORDS = new Set([
  // What the program is told to do.
  'run', 'exec', 'resume', 'tui', 'agent',
  '-c', '-p', '--', '--ask-for-approval', '--continue', '--dangerously-bypass-hook-trust', '--disable-auto-update',
  '--disable-project-configs', '--force', '--include-partial-messages', '--json', '--last', '--local', '--no-alt-screen',
  '--no-daemon', '--sandbox', '--skip-git-repo-check', '--trust', '--verbose'
]);
// An id a program or the hub has made, or OpenClaw's first chat. A person can name a chat of OpenClaw freely with
// /session, and that name then stands where the others have an id.
const ID = /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|ses_[A-Za-z0-9]{16,}|agent:main:main)$/i;
const FILE = /^\/[\w./-]+$/;
// Their value is shown when it looks like this, and any other value as its length.
const VALUES = new Map(Object.entries({
  '--agent': /^main$/, '--ask-for-approval': /^never$/, '--input-format': /^stream-json$/, '--mcp-config': FILE,
  '--model': /^[\w.:/@[\]-]+$/, '--output-format': /^stream-json$/, '--permission-mode': /^acceptEdits$/, '--resume': ID,
  '--sandbox': /^danger-full-access$/, '--session': ID, '--session-id': ID, '--settings': FILE,
  // A command of Codex with the id behind it.
  'resume': ID
}));
// Their value is a text, also when it looks like an option.
const TEXTS = new Set(['--', '--allowedTools', '--append-system-prompt', '--message', '--prompt']);

const ROOT = path.join(__dirname, '..');
const length = text => `<${text.length} characters>`;

/** The program and its arguments for the log. */
function startLine({ cmd, args }) {
  let before = null, behind = false, scripts = 0;
  const shown = args.map(String).map((arg, index) => {
    const option = before;
    before = null;
    if (behind || TEXTS.has(option)) return length(arg);
    // Codex also takes an option behind `resume`, so an argument that is no value of the last one is looked at below.
    if (VALUES.get(option)?.test(arg)) return arg;
    if (VALUES.has(option) && option !== 'resume') return length(arg);
    // Our scripts, which sign in or prepare something and then start the program; one can start another.
    if (cmd === 'bash' && scripts === index && path.extname(arg) === '.sh' && path.dirname(path.dirname(arg)) === ROOT) {
      scripts++;
      return arg;
    }
    const name = arg.split('=', 1)[0];
    if (name !== arg && TEXTS.has(name)) return `${name}=${length(arg.slice(name.length + 1))}`;
    if (!WORDS.has(arg) && !VALUES.has(arg) && !TEXTS.has(arg)) return length(arg);
    before = arg;
    behind = arg === '--';
    return arg;
  });
  return [cmd, ...shown].join(' ');
}

module.exports = { startLine };
