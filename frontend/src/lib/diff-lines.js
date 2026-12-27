// A unified diff as rows for the Changes pane: { kind, mark, number, text }. Removed lines carry the
// old file's number and all others the new one's, as the two would be read side by side.
export function diffLines(patch) {
  const rows = []
  let before = 0, after = 0, inHunk = false
  for (const line of String(patch || '').replace(/\n$/, '').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) { before = Number(hunk[1]); after = Number(hunk[2]); inHunk = true; rows.push({ kind: 'hunk', mark: '', number: '', text: line }) }
    // The card names the file already; a rename or a changed mode is only said here, so it stays.
    else if (!inHunk && /^(?:diff --git |index |--- |\+\+\+ )/.test(line)) continue
    // Only above the first hunk: inside one, "--- x" is a removed line that starts with "-- x".
    else if (!inHunk || line.startsWith('\\')) rows.push({ kind: 'metadata', mark: '', number: '', text: line })
    else if (line.startsWith('+')) rows.push({ kind: 'addition', mark: '+', number: after++, text: line.slice(1) })
    else if (line.startsWith('-')) rows.push({ kind: 'deletion', mark: '-', number: before++, text: line.slice(1) })
    else { rows.push({ kind: '', mark: '', number: after++, text: line.slice(1) }); before++ }
  }
  return rows
}
export function diffCount(rows) {
  const count = kind => rows.filter(row => row.kind === kind).length
  return `${count('addition')} added, ${count('deletion')} removed`
}
