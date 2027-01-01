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

/** The texts of the prompts that wait, in the order they came. [] also when the transcript is not clear. */
function waitingTexts(lines) {
  let waiting = [], count = 0;
  const taken = text => {
    const at = typeof text === 'string' ? waiting.indexOf(promptText(text)) : -1;
    if (at >= 0) waiting.splice(at, 1);
  };
  for (const line of lines) {
    // Most rows are neither, and a transcript can be long.
    if (!/"queue-operation"|"queued_command"|"type":"user"/.test(line)) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type === 'queue-operation') {
      if (row.operation === 'enqueue') {
        count++;
        // The end of a background command waits in the same queue.
        if (typeof row.content === 'string' && !row.content.startsWith('<task-notification>')) waiting.push(promptText(row.content));
      } else if (row.operation === 'dequeue' || row.operation === 'remove') {
        count = Math.max(0, count - 1);
        taken(row.content);
      } else return [];
      if (count === 0) waiting = [];
    } else if (row.type === 'user' && !row.isSidechain) {
      // A dequeue names no prompt, and the queue is not always taken in order. The prompt itself follows.
      const content = row.message?.content;
      taken(Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : content);
    } else if (row.type === 'attachment' && row.attachment?.type === 'queued_command') taken(row.attachment.prompt);
  }
  return waiting;
}

/** The keys of the prompts that wait, at most ten, for the report of a turn's end. */
function waitingPrompts(payload, env = process.env) {
  const token = env.AGENTHUB_CALLBACK_TOKEN;
  const file = token && reminderTurn.transcriptInHome(payload.transcript_path, env);
  const text = file && reminderTurn.readFrom(file, 0, MAX_TRANSCRIPT_BYTES);
  return text ? waitingTexts(text.split('\n')).slice(-MAX_REPORTED).map(prompt => promptKey(prompt, token)) : [];
}

module.exports = { promptText, promptKey, waitingTexts, waitingPrompts };
