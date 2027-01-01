// Two texts as the rows lib/diff-lines.js gives the Changes pane, so that both are drawn the same way.
// What is equal at the start and the end is cut off first. The rest is compared with a table whose size is the
// product of both lengths; past MAX_CELLS the whole middle counts as replaced, or a large file would freeze the page.
const MAX_CELLS = 4e6, CONTEXT = 3
const lines = text => text ? text.replace(/\n$/, '').split('\n') : []

export function compareTexts(before, after) {
  const a = lines(before), b = lines(after), rows = []
  let start = 0, endA = a.length, endB = b.length
  while (start < endA && start < endB && a[start] === b[start]) start++
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const n = endA - start, m = endB - start
  const same = j => rows.push({ kind: '', mark: '', number: j + 1, text: b[j] })
  const gone = i => rows.push({ kind: 'deletion', mark: '-', number: i + 1, text: a[i] })
  const added = j => rows.push({ kind: 'addition', mark: '+', number: j + 1, text: b[j] })
  for (let k = 0; k < start; k++) same(k)
  if (n * m > MAX_CELLS) {
    for (let i = start; i < endA; i++) gone(i)
    for (let j = start; j < endB; j++) added(j)
  } else {
    // longest[i, j]: how many lines the rests from i and from j have in common.
    const width = m + 1, longest = new Uint32Array((n + 1) * width)
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      longest[i * width + j] = a[start + i] === b[start + j]
        ? longest[(i + 1) * width + j + 1] + 1
        : Math.max(longest[(i + 1) * width + j], longest[i * width + j + 1])
    let i = 0, j = 0
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) { same(start + j); i++; j++ }
      else if (j >= m || i < n && longest[(i + 1) * width + j] >= longest[i * width + j + 1]) gone(start + i++)
      else added(start + j++)
    }
  }
  for (let k = endB; k < b.length; k++) same(k)
  return fold(rows)
}

function fold(rows) {
  const near = new Uint8Array(rows.length)
  rows.forEach((row, i) => { if (row.kind) near.fill(1, Math.max(0, i - CONTEXT), i + CONTEXT + 1) })
  const result = []
  for (let i = 0; i < rows.length; i++) {
    if (near[i]) { result.push(rows[i]); continue }
    let end = i
    while (end < rows.length && !near[end]) end++
    result.push({ kind: 'hunk', mark: '', number: '', text: `${end - i} ${end - i === 1 ? 'line' : 'lines'} without a change` })
    i = end - 1
  }
  return result
}
