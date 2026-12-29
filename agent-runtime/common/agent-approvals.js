'use strict';
// What a tool call that waits for a person's approval wants to do, from the tool's own input
// (#835): the tool, the agent's description of it, and the whole command, path or url. The
// Workspace showed only "Do you want to proceed?" from the terminal screen, and a CLI scrolls a
// long command's first lines away there.
//
// Used by the hooks that report an approval and by the session agent that relays it to the
// session's viewers. It never goes to the hub's permission requests, which the chat relays post
// (docs/decision-requests.md).

const MAX_TOOL = 200;
const MAX_DESCRIPTION = 1000;
const MAX_DETAIL = 20_000;
const MAX_ID = 64;
const DETAIL_FIELDS = ['command', 'file_path', 'notebook_path', 'url', 'query', 'pattern'];

function text(value, max) {
  if (typeof value !== 'string') return '';
  // A cut through a surrogate pair would leave half a character for JSON.stringify to escape.
  return value.length > max ? value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : value;
}

/** The approval a hook payload ({tool_name, tool_input}) asks for, or null without a tool. */
function approvalOf(payload) {
  const tool = text(payload?.tool_name, MAX_TOOL).trim();
  if (!tool) return null;
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const field = DETAIL_FIELDS.find(name => typeof input[name] === 'string' && input[name].trim());
  let detail = field ? input[field] : '';
  if (!field && Object.keys(input).length) { try { detail = JSON.stringify(input, null, 2); } catch {} }
  return normalizeApproval({ tool, description: input.description, detail });
}

/** The same bounds for what arrives at the session agent, which cannot trust the sender. */
function normalizeApproval(value) {
  const tool = text(value?.tool, MAX_TOOL).trim();
  if (!tool) return null;
  const detail = text(value.detail, MAX_DETAIL);
  const id = text(value.id, MAX_ID);
  return { ...(id ? { id } : {}), tool, description: text(value.description, MAX_DESCRIPTION), detail,
    ...(value.truncated === true || (typeof value.detail === 'string' && value.detail.length > MAX_DETAIL) ? { truncated: true } : {}) };
}

/** The approval with `mask` applied to every text a viewer will read. */
function maskApproval(approval, mask) {
  return { ...approval, description: mask(approval.description), detail: mask(approval.detail) };
}

module.exports = { approvalOf, normalizeApproval, maskApproval };
