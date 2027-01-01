// Pure helpers for continuing an autonomous session interactively (docs/session-mode-conversion.md).

/** Runtimes whose CLI resumes the same conversation after the mode flips. */
const KEEPS_CONVERSATION = new Set(['Claude', 'Codex', 'OpenCode', 'OpenClaw'])

export function keepsConversation(agent) {
  return KEEPS_CONVERSATION.has(agent)
}

/** The one-line hint under the card's buttons, so the person knows what they get. */
export function conversionHint(agent) {
  return keepsConversation(agent)
    ? `${agent} keeps the conversation — the agent continues where the run stopped.`
    : `${agent || 'This runtime'} starts a new conversation in the same workspace; the files stay, the chat history does not.`
}

/** Whether the card belongs on this session: the backend's own predicate, never re-derived here. */
export function canConvert(session) {
  return session?.canConvertToInteractive === true
}

/** Label for the header once a session was converted; null if it never was. */
export function convertedLabel(session) {
  const from = session?.convertedFrom
  return from ? `converted from ${String(from).toLowerCase()}` : null
}

/** The text of a failed convert call; api.js has already made a sentence of the answer. */
export function conversionErrorText(error) {
  return error?.message || 'The session could not be converted.'
}
