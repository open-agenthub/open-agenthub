// History and even the status bar can repeat the last image. Read only the prompt
// ending at the cursor. An incomplete redraw is neither a paste nor a receipt.
export function filePrompt(term, agent) {
  const marker = { Claude: '❯', Codex: '›' }[agent]
  const buffer = term.buffer.active
  const line = y => buffer.getLine(buffer.baseY + y)?.translateToString(true) || ''
  if (agent === 'OpenClaw') {
    // The local TUI draws rules around the editor and keeps the cursor on its last row.
    if (!/^─{3}/.test(line(buffer.cursorY + 1))) return null
    let body = ''
    for (let y = buffer.cursorY; y >= 0; y--) {
      if (/^─{3}/.test(line(y))) return body.replace(/\s/g, '')
      body = line(y) + body
    }
    return null
  }
  if (agent === 'OpenCode') {
    // The welcome composer is centred. Inside a session the same gutter moves left.
    const gutter = line(buffer.cursorY).match(/^ *┃/)?.[0]
    if (!gutter) return null
    let body = ''
    for (let y = buffer.cursorY; y >= 0 && line(y).startsWith(gutter); y--) {
      const part = line(y).slice(gutter.length).trim()
      if (y < buffer.cursorY && !part) break
      if (y === buffer.cursorY && buffer.cursorX === gutter.length + 2) return ''
      body = part + body
    }
    return body.replace(/\s/g, '') || null
  }
  let value = ''
  for (let y = buffer.cursorY; y >= 0; y--) {
    const row = line(y)
    if (marker ? row.startsWith(marker) : /^\s*[>❯›](?:\s|$)/.test(row)) {
      // Placeholder text and suggestions sit after the cursor in an empty input.
      const start = row.search(/[>❯›]/) + 2
      if (y === buffer.cursorY && buffer.cursorX === start) return ''
      return (row.slice(start - 1) + value).replace(/\s/g, '') || null
    }
    if (!row.trim() || /^─{3}/.test(row)) break
    value = row + value
  }
  return null
}

export function pastedFile(before, after, path) {
  if (before == null || !after || !after.startsWith(before)) return false
  const added = after.slice(before.length)
  return /^\[Image#?\d+\]$/.test(added) || added === path.replace(/\s/g, '')
}
