// History and even the status bar can repeat the last image. Read only the prompt
// ending at the cursor. An incomplete redraw is neither a paste nor a receipt.
// Home puts the cursor at the start of real text as well. Claude and Codex draw what they
// suggest dim in every cell; anything else was typed by somebody.
function onlyHint(line, start) {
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
    // One block behind a gutter: a blank row, the text, a blank row, the mode, then its foot.
    // The welcome composer is centred. Inside a session the same gutter moves left.
    const gutter = line(buffer.cursorY).match(/^ *┃/)?.[0]
    if (!gutter) return null
    let top = buffer.cursorY, foot = buffer.cursorY
    // The command menu sits right on top and has a gutter on both sides.
    const menu = row => /┃\s*$/.test(row.slice(gutter.length))
    while (top > 0 && line(top - 1).startsWith(gutter) && !menu(line(top - 1))) top--
    while (line(foot).startsWith(gutter)) foot++
    if (!line(foot).startsWith(gutter.replace('┃', '╹'))) return null
    let body = ''
    for (let y = top + 1; y < foot - 2; y++) body += line(y).slice(gutter.length)
    body = body.replace(/\s/g, '')
    const home = buffer.cursorY === top + 1 && buffer.cursorX === gutter.length + 2
    // The hint is not dim here, and it wraps on a phone.
    if (home && (!body || /^Askanything(?:…|\.{3})".+"$/.test(body))) return ''
    return body || null
  }
  if (!marker) return null
  let value = ''
  for (let y = buffer.cursorY; y >= 0; y--) {
    const row = line(y)
    if (row.startsWith(marker)) {
      if (y === buffer.cursorY && buffer.cursorX === 2) {
        // Text can also follow below the cursor, up to the rule under the input.
        let end = y + 1
        while (end < term.rows && !/^─{3}/.test(line(end))) end++
        if (end === term.rows) end = y + 1
        const rows = Array.from({ length: end - y }, (_, i) => buffer.getLine(buffer.baseY + y + i))
        if (rows.every((row, i) => onlyHint(row, i ? 0 : 2))) return ''
      }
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
