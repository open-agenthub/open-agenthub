import { expect, it } from 'vitest'
import { filePrompt, pastedFile } from './file-prompt.js'

function screen(cursorX, cursorY, ...rows) {
  return { rows: rows.length, buffer: { active: { baseY: 10, cursorX, cursorY,
    getLine: y => ({ length: 80, translateToString: () => rows[y - 10] || '',
      getCell: x => ({ getChars: () => rows[y - 10]?.[x] || '', isDim: () => rows[y - 10]?.endsWith(' (dim)') }) }) } } }
}
const openCode = (cursorX, cursorY, ...rows) => screen(cursorX, cursorY, 'reply', '  ┃', ...rows.map(row => '  ┃  ' + row),
  '  ┃', '  ┃  Build · Mock model', '  ╹▀▀▀▀')

it('reads the whole OpenCode block, as version 1.18.35 draws it', () => {
  const full = openCode(8, 3, '[Image 1] /demo.', 'csv')
  expect(filePrompt(full, 'OpenCode')).toBe('[Image1]/demo.csv')
  expect(pastedFile('', '[Image1]', '/demo.png')).toBe(true)
  expect(filePrompt(openCode(5, 2, ''), 'OpenCode')).toBe('')
  expect(filePrompt(openCode(5, 2, 'Ask anything… "What is the tech stack?"'), 'OpenCode')).toBe('')
  expect(filePrompt(openCode(5, 2, 'Ask anything… "Fix a TODO in the', 'codebase"'), 'OpenCode')).toBe('')
  for (const [x, y, ...rows] of [[5, 2, 'existing draft'], [5, 3, 'existing draft', ''], [5, 2, '', 'existing draft'],
    [5, 2, '', '', 'existing draft'], [5, 4, 'existing draft', '', '']])
    expect(filePrompt(openCode(x, y, ...rows), 'OpenCode')).toBe('existingdraft')
  expect(filePrompt(openCode(5, 2, 'Ask anything… "unfinished draft'), 'OpenCode')).not.toBe('')
  expect(filePrompt(screen(5, 1, '  ┃', '  ┃'), 'OpenCode')).toBeNull()
  const menu = screen(14, 2, '  ┃ No matching items      ┃', '  ┃', '  ┃  /demo.csv', '  ┃', '  ┃  Build', '  ╹▀▀▀')
  expect(filePrompt(menu, 'OpenCode')).toBe('/demo.csv')
})

it('tells a dim hint from text in Claude and Codex, also below the cursor', () => {
  for (const [agent, mark] of [['Claude', '❯'], ['Codex', '›']]) {
    const read = (...rows) => filePrompt(screen(2, 1, '────', ...rows, '────', '  auto mode on'), agent)
    expect(read(mark)).toBe('')
    expect(read(mark + ' Try "fix it" (dim)')).toBe('')
    expect(read(mark + ' Ask anything... "unfinished draft')).not.toBe('')
    expect(read(mark, '  abc')).not.toBe('')
    expect(filePrompt(screen(2, 0, mark, '', '  status'), agent)).toBe('')
  }
})

it('reads only the ruled input in OpenClaw', () => {
  expect(filePrompt(screen(4, 3, 'history', '────', '/demo', '.csv', '────'), 'OpenClaw')).toBe('/demo.csv')
  expect(filePrompt(screen(0, 1, '────', '', '────'), 'OpenClaw')).toBe('')
  expect(filePrompt(screen(0, 1, 'history', ''), 'OpenClaw')).toBeNull()
})

it('does not count the sign-in screen or a repeated marker as a paste', () => {
  expect(filePrompt(screen(0, 1, 'Press any key to log in...', ''), 'Cursor')).toBeNull()
  expect(pastedFile('[Image#1]', '[Image#1]', '/demo.png')).toBe(false)
  expect(pastedFile('', '/demo.csv', '/demo.csv')).toBe(true)
})
