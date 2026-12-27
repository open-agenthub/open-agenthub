import { expect, it } from 'vitest'
import { diffCount, diffLines } from './diff-lines.js'
it('numbers removed lines by the old file and the rest by the new one', () => {
  const rows = diffLines('--- a/x\n+++ b/x\n@@ -41,3 +41,4 @@ test\n one\n-two\n+2\n+3\n four\n\\ No newline at end of file\n')
  expect(rows.map(r => [r.kind, r.mark, r.number, r.text]).slice(3)).toEqual([
    ['', '', 41, 'one'], ['deletion', '-', 42, 'two'], ['addition', '+', 42, '2'], ['addition', '+', 43, '3'], ['', '', 44, 'four'],
    ['metadata', '', '', '\\ No newline at end of file']])
  expect(diffCount(rows)).toBe('2 added, 1 removed')
})
it('counts a removed line that looks like a file header', () => {
  const rows = diffLines('--- a/x\n+++ b/x\n@@ -1 +1 @@\n--- old\n+++ new\n')
  expect(rows.slice(3).map(r => [r.kind, r.text])).toEqual([['deletion', '-- old'], ['addition', '++ new']])
  expect(diffCount(rows)).toBe('1 added, 1 removed')
})
