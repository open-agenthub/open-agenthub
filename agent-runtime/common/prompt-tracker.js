'use strict';

// Whether a person may have left something in the prompt, from the order of what goes into the terminal (#1210,
// docs/chat-relay.md). A CLI reports a submitted prompt late: after a slow hook, or at the end of a turn for a message it
// had queued. By time, whatever was typed until then would belong to the message it reports.
//
// Every Enter is one open submission, and a report closes one. Which one a report means is not said, so the prompt counts
// as free only when it closes the last open one and nothing was typed after that Enter.

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

function createPromptTracker() {
  let held = false;
  let open = 0;
  let endsWithEnter = false;
  // Numbers what was typed: two people can press a key in the same millisecond.
  let count = 0;
  let inPaste = false;
  let last = '';

  function text() { held = true; endsWithEnter = false; count++; }
  function enter() { open++; endsWithEnter = true; }

  return {
    get held() { return held; },
    get count() { return count; },
    text,
    /** An Enter that submits what is in the prompt. */
    enter,
    /** What a person sent to the terminal. True when it ends with an Enter. */
    keys(data) {
      for (let at = 0; at < data.length; at++) {
        if (data.startsWith(PASTE_START, at)) { inPaste = true; text(); last = ''; at += PASTE_START.length - 1; continue; }
        if (data.startsWith(PASTE_END, at)) { inPaste = false; last = ''; at += PASTE_END.length - 1; continue; }
        // A backslash or Alt before it makes a line break of it. Taken for a submission, a later report would free a draft.
        const submits = data[at] === '\r' && !inPaste && last !== '\\' && last !== '\x1b';
        text();
        if (submits) enter();
        last = data[at];
      }
      return endsWithEnter;
    },
    reported() {
      if (!open) return;
      open--;
      if (!open && endsWithEnter) held = false;
    },
    /** Nothing is queued any more, so no report is missing. What was typed still counts. */
    settle() { open = 0; },
    /** What was typed has left the prompt for certain. */
    free() { held = false; }
  };
}

module.exports = { createPromptTracker };
