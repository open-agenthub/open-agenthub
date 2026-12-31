// History and even the status bar can repeat the last image. Read only the prompt
// ending at the cursor. An incomplete redraw is neither a paste nor a receipt.
export function filePrompt(term, agent) {
  const marker = agent === 'Claude' ? '❯' : '›'
  const buffer = term.buffer.active
  let value = ''
  for (let y = buffer.cursorY; y >= 0; y--) {
    const row = buffer.getLine(buffer.baseY + y)?.translateToString(true) || ''
    if (row.startsWith(marker + ' ') || row.startsWith(marker + '\u00a0') || row === marker) {
      // Placeholder text and suggestions sit after the cursor in an empty input.
      if (y === buffer.cursorY && buffer.cursorX === 2) return ''
      return (row.slice(1) + value).replace(/\s/g, '') || null
    }
    if (!row.trim() || /^─{3}/.test(row)) break
    value = row + value
  }
  return null
}

export function pastedFile(before, after, path) {
  if (before == null || !after || !after.startsWith(before)) return false
  const added = after.slice(before.length)
  return /^\[Image#\d+\]$/.test(added) || added === path.replace(/\s/g, '')
}
