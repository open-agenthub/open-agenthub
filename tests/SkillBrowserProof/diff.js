// Two texts as the rows lib/diff-lines.js gives the Changes pane, so that both are drawn the same way.
// Lines at the start and end that are equal are cut off first; what is left is compared with a table, which
// costs memory by the product of both lengths. Past the limit the whole middle counts as replaced.
const MAX_CELLS = 4e6, CONTEXT = 3
export function compare(before, after) {
  const a = before.split('\n'), b = after.split('\n')
  let start = 0, endA = a.length, endB = b.length
  while (start < endA && start < endB && a[start] === b[start]) start++
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const n = endA - start, m = endB - start, rows = []
  const same = (i, j) => rows.push({ kind: '', mark: '', number: j + 1, text: b[j], i })
  const del = i => rows.push({ kind: 'deletion', mark: '-', number: i + 1, text: a[i] })
  const add = j => rows.push({ kind: 'addition', mark: '+', number: j + 1, text: b[j] })
  for (let k = 0; k < start; k++) same(k, k)
  if (n * m > MAX_CELLS) { for (let i = start; i < endA; i++) del(i); for (let j = start; j < endB; j++) add(j) }
  else {
    const w = m + 1, t = new Uint32Array((n + 1) * w)
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      t[i * w + j] = a[start + i] === b[start + j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1])
    let i = 0, j = 0
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) same(start + i++, start + j++)
      else if (j >= m || i < n && t[(i + 1) * w + j] >= t[i * w + j + 1]) del(start + i++)
      else add(start + j++)
    }
  }
  for (let k = 0; endB + k < b.length; k++) same(endA + k, endB + k)
  return fold(rows)
}
function fold(rows) {
  const near = new Uint8Array(rows.length)
  rows.forEach((r, i) => { if (r.kind) near.fill(1, Math.max(0, i - CONTEXT), i + CONTEXT + 1) })
  const out = []
  for (let i = 0; i < rows.length; i++) {
    if (near[i]) { out.push(rows[i]); continue }
    let end = i; while (end < rows.length && !near[end]) end++
    out.push({ kind: 'hunk', mark: '', number: '', text: `${end - i} ${end - i === 1 ? 'line' : 'lines'} without a change` })
    i = end - 1
  }
  return out
}
