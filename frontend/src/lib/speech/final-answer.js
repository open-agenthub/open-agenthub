// What the agent has to say since the person's last message: at the end of a turn, what it wrote after its last
// tool call. Text between two calls ("Let me look at the tests") is not the answer.

// Nobody typed these: a background task that ended, a summary, another agent's message (#1000, #186). They are
// never read aloud and are not the person's. The agent may take one as a new turn, so text right before it
// ended a turn and still counts, and one that waits at the end does not hide the answer.
const AUTOMATIC = ['note', 'fleet']

/** From conversation entries ({ role, text, index }): { index, text, parts } or null; index is where the newest
    answer begins, parts are all of them with their own. */
export function finalAnswer(items) {
  const parts = []
  let index = -1, ends = true, newest = true
  for (let i = items.length - 1; i >= 0 && items[i].role !== 'user'; i--) {
    const { role, text } = items[i], at = items[i].index ?? i
    if (role === 'assistant') { if (ends) { parts.unshift({ index: at, text }); if (newest) index = at } }
    else {
      ends = AUTOMATIC.includes(role)
      if (parts.length) newest = false
    }
  }
  const text = parts.map(part => part.text).join('\n\n')
  return text.trim() ? { index, text, parts } : null
}

/** The index of the person's last message, or -1. */
export function lastAsked(items) {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].role === 'user') return items[i].index ?? i
  return -1
}

/** A chat stream's items in the shape above. */
export function streamEntries(items) {
  return items.flatMap((item, index) => item.kind === 'user' ? [{ role: 'user', text: item.text, index }]
    : item.kind === 'notice' ? [{ role: 'note', text: item.note.text, index }]
    : item.kind === 'assistant' ? item.blocks.filter(block => block.type !== 'thinking').map(block => ({ role: block.type === 'text' ? 'assistant' : 'tool', text: block.text || '', index })) : [])
}
