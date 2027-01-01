'use strict';
// What a tool call that waits for a person's approval wants to do, from the tool's own input
// (#835): the tool, the agent's description of it, the command, path or url, and every other value
// of the call as `more`. The Workspace showed only "Do you want to proceed?" from the terminal
// screen, and a CLI scrolls a long command's first lines away there. `complete` says that nothing was
// left out: a url alone does not tell a DELETE from a GET, nor a path what is written to it, and a
// pod from an older image sends just that without a word.
//
// Used by the hooks that report an approval and by the session agent that relays it to the
// session's viewers. It never goes to the hub's permission requests, which the chat relays post
// (docs/decision-requests.md).

const MAX_TOOL = 200;
const MAX_DESCRIPTION = 1000;
const MAX_DETAIL = 20_000;
const MAX_ID = 64;
const MAX_MORE = 64;
// One report of a hook to the session agent; the agent takes 256 KB.
const MAX_REPORT_BYTES = 200 * 1024;
const TOO_LONG = 'This text is too long to show here. Look at it in the terminal.';
const DETAIL_FIELDS = ['command', 'file_path', 'notebook_path', 'url', 'query', 'pattern'];

function text(value, max) {
  if (typeof value !== 'string') return '';
  // A cut through a surrogate pair would leave half a character for JSON.stringify to escape.
  return value.length > max ? value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : value;
}

/** The approval a hook payload ({tool_name, tool_input}) asks for, or null without a tool. Whole: the
 * session agent shortens it. */
function approvalOf(payload) {
  const tool = typeof payload?.tool_name === 'string' ? payload.tool_name.trim() : '';
  if (!tool) return null;
  const known = payload.tool_input !== null && typeof payload.tool_input === 'object';
  const input = known ? payload.tool_input : {};
  const field = DETAIL_FIELDS.find(name => typeof input[name] === 'string' && input[name].trim());
  const described = typeof input.description === 'string' && input.description.length <= MAX_DESCRIPTION;
  const more = Object.entries(input).filter(([name]) => name !== field && !(described && name === 'description'))
    // A string as it is, so that session secrets with line breaks are still recognised and masked.
    .map(([name, value]) => ({ name, value: typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '' }));
  const approval = { tool, description: typeof input.description === 'string' ? input.description : '', detail: field ? input[field] : '',
    // An input of another shape is not shown at all, so nothing may say that this is all of it.
    ...(more.length ? { more } : {}), ...(known && tool.length <= MAX_TOOL ? { complete: true } : {}) };
  return Buffer.byteLength(JSON.stringify(approval)) <= MAX_REPORT_BYTES ? approval : withoutLongTexts(approval);
}

// The session agent refuses a report above its bound, and the person would see no command at all.
function withoutLongTexts({ complete, ...approval }) {
  const fit = value => value.length > MAX_DESCRIPTION ? TOO_LONG : value;
  const short = { ...approval, tool: fit(approval.tool), description: fit(approval.description), detail: fit(approval.detail), truncated: true,
    ...(approval.more ? { more: approval.more.slice(0, MAX_MORE).map(entry => ({ name: fit(entry.name), value: fit(entry.value) })) } : {}) };
  // Many values, each below its bound, can still be too much together.
  return Buffer.byteLength(JSON.stringify(short)) <= MAX_REPORT_BYTES ? short
    : { tool: short.tool, description: '', detail: short.detail || TOO_LONG, truncated: true };
}

/** What the session's viewers get of a reported approval. The session agent cannot trust the sender for
 * the bounds. */
function normalizeApproval(value, mask = text => text) {
  const whole = given => typeof given === 'string' ? mask(given) : '';
  const tool = text(whole(value?.tool), MAX_TOOL).trim();
  if (!tool) return null;
  const allDetail = whole(value.detail);
  const detail = text(allDetail, MAX_DETAIL);
  const id = text(value.id, MAX_ID);
  const given = Array.isArray(value.more) ? value.more : [];
  let truncated = value.truncated === true || allDetail.length > MAX_DETAIL || given.length > MAX_MORE;
  // One bound for all of it: parallel requests travel in every activity frame.
  let room = MAX_DETAIL - detail.length;
  const more = [];
  for (const entry of given.slice(0, MAX_MORE)) {
    if (typeof entry?.name !== 'string' || typeof entry.value !== 'string') { truncated = true; continue; }
    const allName = whole(entry.name), allValue = whole(entry.value);
    const name = text(allName, Math.min(room, MAX_TOOL)), content = text(allValue, room - name.length);
    if (name !== allName || content !== allValue) truncated = true;
    room -= name.length + content.length;
    more.push({ name, value: content });
  }
  return { ...(id ? { id } : {}), tool, description: text(whole(value.description), MAX_DESCRIPTION), detail, ...(more.length ? { more } : {}),
    ...(truncated ? { truncated: true } : value.complete === true ? { complete: true } : {}) };
}

/** The approval with `mask` applied to every text a viewer will read. */
function maskApproval(approval, mask) {
  return { ...approval, description: mask(approval.description), detail: mask(approval.detail),
    ...(approval.more ? { more: approval.more.map(entry => ({ name: mask(entry.name), value: mask(entry.value) })) } : {}) };
}

module.exports = { approvalOf, normalizeApproval, maskApproval };
