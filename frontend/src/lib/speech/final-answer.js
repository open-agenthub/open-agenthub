// The agent's last message of its turn: what it wrote after its last tool call. Text between two
// calls ("Let me look at the tests") is not the answer.

/** From conversation entries ({ role, text, index }): { index, text, asked } or null. */
export function finalAnswer(items) {
  const parts = []
  let index = -1
  for (let i = items.length - 1; i >= 0 && items[i].role === 'assistant'; i--) { parts.unshift(items[i].text); index = items[i].index ?? i }
  if (!parts.join('').trim()) return null
  return { index, text: parts.join('\n\n') }
}

/** The index of the person's last message, or -1. */
export function lastAsked(items) {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].role === 'user') return items[i].index ?? i
  return -1
}

/** A chat stream's items in the shape above. */
export function streamEntries(items) {
  return items.flatMap((item, index) => item.kind === 'user' ? [{ role: 'user', text: item.text, index }]
    : item.kind === 'assistant' ? item.blocks.filter(block => block.type !== 'thinking').map(block => ({ role: block.type === 'text' ? 'assistant' : 'tool', text: block.text || '', index })) : [])
}
