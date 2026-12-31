import { expect, it } from 'vitest'
import { filePrompt, pastedFile } from './file-prompt.js'

function screen(cursorX, cursorY, ...rows) {
  return { buffer: { active: { baseY: 10, cursorX, cursorY,
    getLine: y => ({ length: 80, translateToString: () => rows[y - 10] || '',
      getCell: x => ({ getChars: () => rows[y - 10]?.[x] || '', isDim: () => false }) }) } } }
}

it('reads the OpenCode gutter before and after the composer moves', () => {
  const full = screen(8, 2, '  ┃', '  ┃  [Image 1] /demo.', '  ┃  csv', '  ┃')
  expect(filePrompt(full, 'OpenCode')).toBe('[Image1]/demo.csv')
  expect(pastedFile('', '[Image1]', '/demo.png')).toBe(true)
  expect(filePrompt(screen(26, 0, '                       ┃  Ask anything… "What is the tech stack"'), 'OpenCode')).toBe('')
  expect(filePrompt(screen(5, 0, '  ┃  existing draft'), 'OpenCode')).toBe('existingdraft')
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
