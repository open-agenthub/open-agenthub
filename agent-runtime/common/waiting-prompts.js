'use strict';

// Which prompts still wait when a turn of Claude ends (#1121). A prompt that arrives while the turn's
// last answer is written runs as the next turn, and no hook says so: the prompt hook names the running
// turn, and none fires when the next one starts. The transcript has it. The hub needs to know, because
// the end of this turn is not the answer to a message from chat that has not started yet.

const crypto = require('node:crypto');
const reminderTurn = require('./reminder-turn');

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_REPORTED = 10;

/** One text for a prompt as the hub typed it and as the CLI keeps it, which wraps a long one. The same
 * rule is in backend/Chat/ChatPromptKey.cs; test/fixtures/prompt-keys.json holds both to it. */
function promptText(text) {
  return text.replace(/<\/?pasted_content(?: [^>]*)?>/g, ' ').replace(/[ \t\r\n\f\v]+/g, ' ').replace(/^ | $/g, '');
}

/** Keyed, because the plain hash of a short message can be guessed. */
function promptKey(text, token) {
  return crypto.createHmac('sha256', token).update(promptText(text)).digest('hex').slice(0, 32);
}

// A prompt whose text the queue does not show. Claude queues what starts with a slash without its text, and every
// message with a file starts with the path of the file. Pictures alone are queued as their numbers.
const HIDDEN = '/';
const PICTURES = /^(?:\[Image #\d+\] ?)+$/;
const shown = text => { const plain = promptText(text); return plain.startsWith('/') || PICTURES.test(plain) ? HIDDEN : plain; };

/**
 * What the transcript says at the end of a turn: the texts of the prompts that `wait`, in the order they came,
 * HIDDEN for one without a text, and which of the hidden ones `started` in this turn. Nothing when it is not clear.
 */
function readPrompts(lines) {
  let waiting = [], count = 0;
  let started = [], answering = false;
  const removed = [];
  let pictures = null;
  const take = text => {
    const at = waiting.indexOf(text);
    if (at >= 0) waiting.splice(at, 1);
  };
  for (const line of lines) {
    // Most rows are neither, and a transcript can be long.
    if (!/"queue-operation"|"queued_command"|"type":"user"|"type":"assistant"/.test(line)) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type === 'queue-operation') {
      if (row.operation === 'enqueue') {
        count++;
        // The end of a background command waits in the same queue.
        if (typeof row.content !== 'string') waiting.push(HIDDEN);
        else if (!row.content.startsWith('<task-notification>')) waiting.push(shown(row.content));
      } else if (row.operation === 'dequeue' || row.operation === 'remove') {
        count = Math.max(0, count - 1);
        if (typeof row.content === 'string') { take(shown(row.content)); removed.push(shown(row.content)); }
      } else return { waiting: [], started: [] };
      if (count === 0) waiting = [];
    } else if (row.type === 'assistant') {
      if (!row.isSidechain) answering = true;
    } else if (row.type === 'attachment' && row.attachment?.type === 'queued_command' && typeof row.attachment.prompt === 'string') {
      // A prompt that is taken into the running turn leaves two rows, a remove and this one.
      const at = removed.indexOf(shown(row.attachment.prompt));
      if (at >= 0) removed.splice(at, 1);
      start(row.attachment.prompt, at < 0);
    } else if (row.type === 'user' && !row.isSidechain) {
      // A dequeue names no prompt, and the queue is not always taken in order. The prompt itself follows.
      const content = row.message?.content;
      const text = Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : content;
      if (typeof text !== 'string' || !text) continue;
      if (row.isMeta) {
        // The files behind the numbers of the pictures, which is how the message was typed.
        const files = [...text.matchAll(/\[Image: source: ([^\]\n]+)\]/g)].map(match => match[1]);
        if (pictures && files.length) { pictures.push(...files); started[started.length - 1] = promptText(pictures.join(' ')); }
      } else if (row.origin?.kind === 'plugin') take(HIDDEN);
      else {
        // The agent has written since the last prompt, so this one starts a turn. Several that waited start together.
        if (answering) { started = []; answering = false; }
        start(text);
      }
    }
  }
  return { waiting, started };

  function start(text, waited = true) {
    const plain = promptText(text), as = shown(text);
    if (waited) take(as);
    pictures = null;
    if (as !== HIDDEN) return;
    if (PICTURES.test(plain)) pictures = [];
    started.push(plain);
  }
}

/** For the report of a turn's end, at most ten of each: the keys of the prompts that `waiting`, HIDDEN as it is, and of
 * the hidden ones that `started` in this turn, each as often as it did. Nothing at all when no prompt waits. */
function promptReport(payload, env = process.env) {
  const token = env.AGENTHUB_CALLBACK_TOKEN;
  const file = token && reminderTurn.transcriptInHome(payload.transcript_path, env);
  const text = file && reminderTurn.readFrom(file, 0, MAX_TRANSCRIPT_BYTES);
  if (!text) return {};
  const { waiting, started } = readPrompts(text.split('\n'));
  if (!waiting.length) return {};
  const keys = list => list.slice(-MAX_REPORTED).map(prompt => prompt === HIDDEN ? HIDDEN : promptKey(prompt, token));
  return { waiting: keys(waiting), ...(waiting.includes(HIDDEN) && started.length ? { started: keys(started) } : {}) };
}

module.exports = { promptText, promptKey, readPrompts, promptReport };
