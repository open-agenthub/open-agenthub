'use strict';

// The task is a person's or a caller's text, and it reaches the CLI as an argument. An argument
// that looks like an option or a subcommand is taken as one, so every driver puts the task behind
// the CLI's own separator, or into the one option that carries it.

const { randomUUID } = require('node:crypto');

// Some CLIs look for a subcommand even behind the separator. A space after a single word keeps it
// from matching one, and the model gets the same word. Behind and not in front, because the CLI
// records the message as it got it and a history view could show an empty first line. No list of
// the known subcommands: it would be out of date with the next CLI version. A slash command is
// left alone, because no subcommand begins with a slash.
function notASubcommand(prompt) {
  return /^[^\s/]\S*$/.test(prompt) ? prompt + ' ' : prompt;
}

// Everything before the task. Only there can a word be an option of ours: a task that reads
// "--resume" must not make a fresh session look like a resumed one.
function ownArguments(args) {
  const separator = args.indexOf('--');
  return separator < 0 ? args : args.slice(0, separator);
}

// A driver that hands the task over on standard input says so with `taskOnStdin`. Then no argument may
// hold it. Without that word an unattended start that has a task and does not pass it on is refused as
// well: it would run with no task, and this check would have looked at nothing.
//
// Asks the driver for the same command with a word of its own as the task and refuses to start when
// that word stands anywhere else. Comparing the real text instead would refuse a harmless task
// that happens to equal one of the driver's own options, and a fixed word one whose system prompt
// or model name contains it.
function assertTaskIsText(driver, env, allowResume) {
  const probe = randomUUID();
  const { args, taskOnStdin } = driver.buildCommand({ ...env, AGENTHUB_PROMPT: probe }, allowResume, { trial: true });
  let found = false;
  args.forEach((arg, index) => {
    if (!String(arg).includes(probe)) return;
    found = true;
    if (taskOnStdin) throw new Error(`Agent driver ${driver.name} passes the task as an argument and on standard input`);
    if (arg === `--prompt=${probe}`) return;
    const last = index === args.length - 1 && arg.trim() === probe;
    if (!last || !['--', '--message'].includes(args[index - 1])) {
      throw new Error(`Agent driver ${driver.name} does not separate the task from its options`);
    }
  });
  const unattended = ['autonomous', 'scheduled'].includes((env.AGENTHUB_MODE || '').toLowerCase());
  if (env.AGENTHUB_PROMPT && unattended && !found && !taskOnStdin) throw new Error(`Agent driver ${driver.name} does not pass the task on`);
}

module.exports = { assertTaskIsText, notASubcommand, ownArguments };
