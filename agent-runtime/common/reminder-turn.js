'use strict';

// Which end of a turn belongs to the skill reminder, and what the agent answered before it (#1090).
//
// The reminder continues the turn, so the agent's last text is its reply to the reminder ("nothing
// new") and no longer the answer the person waits for. The CLIs' own marks do not tell the two
// apart: stop_hook_active and loop_count are set for every continuation, also for one that answers
// a person or another agent. So the reminder hook leaves a note when it asks, and a later end of
// the turn is the reminder's only when the transcript shows no other input since.
//
// Every doubt (no note, another turn, an unreadable transcript, a row nobody knows) counts as "not
// the reminder's": one message too many is cheaper than a lost answer.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REMINDER =
  'Before you finish: is there a reusable procedure, a non-obvious solution, or a helper '
  + 'script in what you just did that belongs in the skill library? If yes, save it with '
  + 'upload_skill (or update the existing skill — pass a local path, the files do not have to '
  + 'go through your context) and mention it in one line. If not, say so in one line and stop.';

const PREFIX = '.agenthub-reminder-turn-';
// What one notification may carry; the relays split the text further.
const MAX_ANSWER_CHARS = 12_000;
const MAX_NOTE_BYTES = 1024 * 1024;
const MAX_TAIL_BYTES = 8 * 1024 * 1024;

/** TMPDIR is private to the pod's user and outside what a pause saves. */
function directory(env) {
  return env.TMPDIR || env.TEMP || os.tmpdir();
}

function conversationOf(payload) {
  const id = payload.session_id || payload.conversation_id;
  return typeof id === 'string' && id ? id : null;
}

/** Claude names a turn by the prompt that started it, Codex by turn_id. Cursor names none. */
function turnOf(payload) {
  const id = payload.prompt_id ?? payload.turn_id;
  return typeof id === 'string' && id ? id : null;
}

function noteFile(conversation, env) {
  return path.join(directory(env), PREFIX + crypto.createHash('sha256').update(conversation).digest('hex').slice(0, 16));
}

/** Cut without leaving half a surrogate pair, which cannot be encoded as UTF-8. */
function clip(text) {
  return text.slice(0, MAX_ANSWER_CHARS).replace(/[\uD800-\uDBFF]$/, '');
}

/**
 * The transcript's real path when it is a file under the agent's own home, else null.
 *
 * The path comes from the hook payload, and what is read from it is posted to the owner's chat.
 * Every transcript a CLI writes lives under $CODEX_HOME or $HOME; anything else (a path with
 * `..`, a symlink planted under the home pointing at /etc or a mounted secret) is not a
 * transcript, and reading it would relay a file nobody chose to share. Resolved before the check,
 * so a symlink is judged by where it leads.
 */
function transcriptInHome(transcriptPath, env = process.env, fsImpl = fs) {
  if (typeof transcriptPath !== 'string' || !path.isAbsolute(transcriptPath)) return null;
  let real;
  try { real = fsImpl.realpathSync(transcriptPath); } catch { return null; }
  for (const root of [env.CODEX_HOME, env.HOME]) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) continue;
    let base;
    try { base = fsImpl.realpathSync(root); } catch { continue; }
    if (base !== path.parse(base).root && real.startsWith(base + path.sep)) return real;
  }
  return null;
}

/** Text of a regular file from `from` on, or null. One descriptor for the checks and the read, and
 * no link as the last component, so the file cannot be swapped in between. */
function readFrom(file, from, limit, fsImpl = fs) {
  let fd;
  try {
    fd = fsImpl.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile() || stat.size < from || stat.size - from > limit) return null;
    const buffer = Buffer.alloc(stat.size - from);
    let read = 0;
    while (read < buffer.length) {
      const count = fsImpl.readSync(fd, buffer, read, buffer.length - read, from + read);
      if (count === 0) break;
      read += count;
    }
    return buffer.toString('utf8', 0, read);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fsImpl.closeSync(fd); } catch { /* nothing left to release */ } }
  }
}

function noteFiles(env, fsImpl) {
  try {
    return fsImpl.readdirSync(directory(env)).filter(name => name.startsWith(PREFIX)).map(name => path.join(directory(env), name));
  } catch { return []; }
}

/** Removes every note but that of `turn`: the answer in it is not masked and has no use any more. */
function forget(env = process.env, fsImpl = fs, turn = null) {
  for (const file of noteFiles(env, fsImpl)) {
    if (turn !== null && load(file, fsImpl)?.turn === turn) continue;
    try { fsImpl.rmSync(file, { force: true }); } catch { /* best effort */ }
  }
}

/** A prompt was submitted. One typed into the running turn carries that turn's id, and the note
 * still says what was answered before; any other prompt ends its use. */
function promptSubmitted(payload, env = process.env, fsImpl = fs) {
  forget(env, fsImpl, turnOf(payload));
}

/** Called by the reminder hook when it asks. `answer` is the last text before the reminder. */
function remember(payload, answer, env = process.env, fsImpl = fs) {
  const conversation = conversationOf(payload);
  forget(env, fsImpl);
  if (!conversation) return;
  const transcript = transcriptInHome(payload.transcript_path, env, fsImpl);
  let offset = null;
  try { if (transcript) offset = fsImpl.statSync(transcript).size; } catch { /* then nothing can be compared later */ }
  const note = { conversation, turn: turnOf(payload), transcript, offset,
    // Whole: the notice of a run shows the last line, and a cut here could leave half a secret in it.
    answer: typeof answer === 'string' ? answer.trim() : '' };
  const file = noteFile(conversation, env);
  const part = file + '.' + crypto.randomBytes(6).toString('hex');
  try {
    // Written beside it and renamed: a reader sees all of it or nothing, and a link planted under
    // the final name is replaced instead of followed.
    fsImpl.writeFileSync(part, JSON.stringify(note), { mode: 0o600, flag: 'wx' });
    fsImpl.renameSync(part, file);
  } catch {
    // Without a note the next end of the turn is sent, as any other.
    try { fsImpl.rmSync(part, { force: true }); } catch { /* best effort */ }
  }
}

function load(file, fsImpl = fs) {
  const raw = readFrom(file, 0, MAX_NOTE_BYTES, fsImpl);
  if (raw === null) return null;
  try {
    const note = JSON.parse(raw);
    return note && typeof note === 'object' && typeof note.conversation === 'string' && typeof note.answer === 'string' ? note : null;
  } catch { return null; }
}

/** The note for exactly this turn of this conversation, or null. */
function noteFor(payload, env = process.env, fsImpl = fs) {
  const conversation = conversationOf(payload);
  if (!conversation) return null;
  const note = load(noteFile(conversation, env), fsImpl);
  return note && note.conversation === conversation && note.turn === turnOf(payload) ? note : null;
}

/** The one note of this pod, for the end of an unattended run: it has no later payload to compare. */
function onlyNote(env = process.env, fsImpl = fs) {
  const files = noteFiles(env, fsImpl);
  return files.length === 1 ? load(files[0], fsImpl) : null;
}

// Items a Codex turn consists of besides messages: the model's own calls and their results.
const CODEX_OWN_ITEM = /^(reasoning|ghost_snapshot|.*_call|.*_call_output|.*_search_output)$/;

function textOf(content, type) {
  if (typeof content === 'string') return content.trim();
  return Array.isArray(content)
    ? content.filter(part => part && type.test(part.type) && typeof part.text === 'string').map(part => part.text).join('\n').trim() : '';
}

/** What one transcript row is for this question: our reminder, other input, the agent's text, or null. */
function readRow(row) {
  if (!row || typeof row !== 'object') return { kind: 'input' };
  if (row.type === 'response_item') {
    const item = row.payload;
    if (!item || typeof item !== 'object') return { kind: 'input' };
    if (item.type !== 'message') return CODEX_OWN_ITEM.test(item.type) ? null : { kind: 'input' };
    if (item.role === 'assistant') return { kind: 'answer', text: textOf(item.content, /^(output_)?text$/) };
    if (item.role !== 'user') return null;
    // The reasons of all Stop hooks arrive in one message, each in its own element.
    const text = textOf(item.content, /^(input_)?text$/);
    const reasons = [...text.matchAll(/<hook_prompt\b[^>]*>([\s\S]*?)<\/hook_prompt>/g)];
    const rest = text.replace(/<hook_prompt\b[^>]*>[\s\S]*?<\/hook_prompt>/g, '').trim();
    return { kind: reasons.length > 0 && !rest && reasons.every(reason => reason[1].trim() === REMINDER) ? 'reminder' : 'input' };
  }
  if (row.type === 'compacted') return { kind: 'input' };
  // A subagent's rows are steps inside the turn.
  if (row.isSidechain === true) return null;
  if (row.type === 'assistant') {
    return { kind: 'answer', text: textOf(row.message?.content, /^text$/), error: row.isApiErrorMessage === true };
  }
  if (row.type === 'attachment') {
    // A prompt taken into the running turn, and a message the fleet mod appended to it.
    return ['queued_command', 'plugin_note'].includes(row.attachment?.type) ? { kind: 'input' } : null;
  }
  if (row.type === 'user') {
    const content = row.message?.content;
    if (Array.isArray(content) && content.length > 0 && content.every(part => part?.type === 'tool_result')) return null;
    // Text a tool call brought along, such as a skill the agent opened.
    if (row.isMeta === true && typeof row.sourceToolUseID === 'string') return null;
    return { kind: row.isMeta === true && textOf(content, /^text$/) === 'Stop hook feedback:\n' + REMINDER ? 'reminder' : 'input' };
  }
  return null;
}

/**
 * What happened since the reminder: `only` when nothing but the reminder was asked, the agent's
 * last `text`, and whether that is the CLI's report of a failed model call. Null when unknown.
 */
function since(note, env = process.env, fsImpl = fs) {
  if (!Number.isSafeInteger(note.offset) || note.offset < 0) return null;
  const file = transcriptInHome(note.transcript, env, fsImpl);
  const tail = file && readFrom(file, note.offset, MAX_TAIL_BYTES, fsImpl);
  if (typeof tail !== 'string') return null;
  let asked = false, other = false, text = '', error = false;
  for (const line of tail.split('\n')) {
    if (!line.trim()) continue;
    let row;
    // The last line can be half written, and then says nothing about what came before it.
    try { row = readRow(JSON.parse(line)); } catch { other = true; continue; }
    if (row?.kind === 'reminder') asked = true;
    else if (row?.kind === 'input') other = true;
    // The answer before the reminder can reach the file after the hook measured it.
    else if (row?.kind === 'answer' && asked && row.text) { text = row.text; error = row.error === true; }
  }
  return { only: asked && !other, text, error };
}

/** A text that ends in a question mark, closing quotes and Markdown aside. It only ever adds a
 * message: the turn itself is recognised without looking at what the agent said. */
function asks(text) {
  return /[?？]["'`*_)\]»”’\s]*$/.test(text);
}

/** True when the turn that ends with `payload` only answered the reminder and has nothing to ask. */
function isReminderTurn(payload, env = process.env, fsImpl = fs) {
  const note = noteFor(payload, env, fsImpl);
  if (!note) return false;
  // Cursor: no transcript to compare, but it counts its own follow-ups and says how the turn ended.
  if (typeof payload.conversation_id === 'string' && payload.stop_hook_active === undefined)
    return Number(payload.loop_count) > 0 && (payload.status === undefined || payload.status === 'completed');
  const turn = since(note, env, fsImpl);
  const last = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message.trim() : '';
  // A transcript that does not hold this answer yet may also lack the input it answers.
  return Boolean(turn && turn.only && !turn.error && turn.text && turn.text === last && !asks(last));
}

/**
 * What to say once the agent waits at its prompt (Claude's idle notice): the answer given before the
 * reminder, or, when something else was answered after it, that with the earlier answer beside it.
 * Null without a note for this turn; the caller then says what it always did.
 */
function idleMessage(payload, env = process.env, fsImpl = fs) {
  const note = noteFor(payload, env, fsImpl);
  if (!note || !note.answer) return null;
  const turn = since(note, env, fsImpl);
  if (!turn) return null;
  if (!turn.text || (turn.only && !turn.error && !asks(turn.text))) return { message: clip(note.answer) };
  return { message: clip(turn.text), earlier: clip(note.answer), ...(turn.error ? { failed: true } : {}) };
}

/** The answer of an unattended run whose last turn was the reminder's, or null. */
function runSummary(env = process.env, fsImpl = fs) {
  const note = onlyNote(env, fsImpl);
  const turn = note && note.answer ? since(note, env, fsImpl) : null;
  return turn && turn.only && !turn.error && turn.text && !asks(turn.text) ? note.answer : null;
}

module.exports = { REMINDER, asks, forget, idleMessage, isReminderTurn, promptSubmitted, remember, runSummary, transcriptInHome };
