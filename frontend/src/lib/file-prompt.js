// History and even the status bar can repeat the last image. Read only the prompt
// ending at the cursor. An incomplete redraw is neither a paste nor a receipt.
// Home puts the cursor at the start of real text as well. Claude and Codex draw what they
// suggest dim, OpenCode draws one fixed sentence; anything else was typed by somebody.
function onlyHint(line, start) {
  const text = line.translateToString(true).slice(start)
  if (!text.trim() || /^Ask anything(?:…|\.{3}) "/.test(text)) return true
  for (let x = start; x < line.length; x++) {
    const cell = line.getCell(x)
    if (cell?.getChars().trim() && !cell.isDim()) return false
  }
  return true
}

export function filePrompt(term, agent) {
  const marker = { Claude: '❯', Codex: '›' }[agent]
  const buffer = term.buffer.active
  const line = y => buffer.getLine(buffer.baseY + y)?.translateToString(true) || ''
  const emptyAt = start => buffer.cursorX === start && onlyHint(buffer.getLine(buffer.baseY + buffer.cursorY), start)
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
      if (y === buffer.cursorY && emptyAt(gutter.length + 2)) return ''
      body = part + body
    }
    return body.replace(/\s/g, '') || null
  }
  if (!marker) return null
  let value = ''
  for (let y = buffer.cursorY; y >= 0; y--) {
    const row = line(y)
    if (row.startsWith(marker)) {
      if (y === buffer.cursorY && emptyAt(2)) return ''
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
  return /^\[Image#?\d+\]$/.test(added) || added === path.replace(/\s/g, '')
}
