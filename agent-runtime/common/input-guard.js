'use strict';

const { detectMenu, OPTION, FOOTER, STEP } = require('./cli-menu');

// The input box of a CLI: its cursor in front of something that is no option of a list.
const PROMPT = /^\s*[❯›>▶➤→](?:\s|$)/;

const squeeze = text => text.replace(/\s+/g, ' ').trim();

/**
 * The dialog on the screen that would take typed text as a choice, or null (#1032). detectMenu also reports
 * a numbered list that the person wrote: in the input box, or further up as their last message. Text waiting
 * for its Enter must not be held back by itself, and an agent at its prompt must take the next message.
 * @param {string[]} rows the visible terminal rows
 * @param {string} typed what was just written and waits for its Enter
 */
function openDialog(rows, typed = '') {
  const menu = detectMenu(rows);
  // A picker can show its navigation help before its rows, or use no numbers at all.
  if (!menu) {
    const footer = rows.findLastIndex(row => FOOTER.test(row));
    return footer >= 0 && !rows.slice(footer + 1).some(row => PROMPT.test(row)) ? { kind: 'unknown' } : null;
  }
  if (menu.kind !== 'choice') return menu;
  const last = rows.findLastIndex(row => OPTION.test(row));
  const below = rows.slice(last + 1);
  if (below.some(row => FOOTER.test(row))) return menu;
  if (below.some(row => PROMPT.test(row) && !STEP.test(row))) return null;
  const own = squeeze(typed);
  // The box wraps and cuts long lines, so the beginning of each entry has to do.
  if (own && menu.options.every(option => own.includes(squeeze(option.label).slice(0, 24)))) return null;
  return menu;
}

module.exports = { openDialog };
