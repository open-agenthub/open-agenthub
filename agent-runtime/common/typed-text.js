'use strict';

// Somebody's text on its way into a CLI. In a terminal a control character is a key, whoever wrote it, so a text
// keeps only its line breaks and tabs. Single characters are left out, because a list of whole sequences
// is never complete. The hub does the same (TypedText.cs); a session can outlive either side.

// C0 without tab and line feed, DEL and C1: some terminals take a single C1 character for a whole sequence.
const CONTROL = /[\x00-\x08\x0e-\x1f\x7f-\x9f]/g;
// Unseen at the start of a line, they would hide where it begins or turn its reading direction.
const UNSEEN_START = /(^|\n)\p{Cf}+/gu;
// A line of a message that looks like one of our own headers, which say who wrote what follows.
const OWN_HEADER = /^(?! {4})(?=[^\S\n]*\[[^\S\n]*(?:AgentHub|Reply from))/gim;
const LINE_BREAK = /\r\n|[\r\v\f\x85\u2028\u2029]/g;

function typedText(text) {
  return String(text).replace(LINE_BREAK, '\n').replace(CONTROL, '').replace(UNSEEN_START, '$1');
}

// A typed message goes in as one bracketed paste (#219). Typed as plain keys, Codex 0.160.0
// classifies the stream as a paste burst and keeps its tail buffered until a UI tick that does
// not come; every Enter after that is appended to the burst as a newline, so a message of about
// 1 KB or more stayed in the prompt for good. OpenCode 1.18.35 reads plain keys one at a time:
// 4 KB took 15 s to arrive and 8 KB had not after a minute. As a paste, 8 KB was in the composer
// of both within 300 ms.
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/** For a text typed as plain keys: there a tab is the key that completes or switches something. */
function typedKeys(text) {
  return typedText(text).replace(/\t/g, ' ');
}

/**
 * A reply the hub types for a person. Where a CLI needs one paste the hub puts the marks around it, and those stay.
 * With `paste` they are added: an older hub does not send them.
 */
function typedReply(data, paste = false) {
  const marked = data.startsWith(PASTE_START) && data.endsWith(PASTE_END);
  if (!marked && !paste) return typedKeys(data);
  return PASTE_START + typedText(marked ? data.slice(PASTE_START.length, -PASTE_END.length) : data) + PASTE_END;
}

/** A name inside a line of ours. It must not be able to end that line or what quotes it there. */
function typedName(name) {
  return typedKeys(name).replace(/\n/g, ' ').replace(/\[/g, '(').replace(/\]/g, ')').replace(/"/g, "'").trim().slice(0, 300);
}

/** A message of the hub as the rest of the pod may use it. */
function typedMessage(message) {
  return {
    ...message,
    body: typedText(message.body).replace(OWN_HEADER, '    '),
    ...(typeof message.from === 'string' ? { from: typedName(message.from) } : {}),
    ...(typeof message.fromTitle === 'string' ? { fromTitle: typedName(message.fromTitle) } : {})
  };
}

module.exports = { PASTE_START, PASTE_END, typedText, typedKeys, typedReply, typedName, typedMessage };
