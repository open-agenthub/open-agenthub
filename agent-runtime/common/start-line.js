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
// Their value is an id, a path, a name or one of a few words.
const VALUES = new Set(['--agent', '--ask-for-approval', '--input-format', '--mcp-config', '--model', '--output-format',
  '--permission-mode', '--resume', '--sandbox', '--session', '--session-id', '--settings']);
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
    if (VALUES.has(option)) return arg;
    // `resume` is a command of Codex with the id behind it.
    if (option === 'resume' && /^[0-9a-f-]{36}$/i.test(arg)) return arg;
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
