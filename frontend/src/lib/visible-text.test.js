import { expect, it } from 'vitest'
import { visibleText } from './visible-text.js'

it('writes out characters that are not seen or change the reading order', () => {
  expect(visibleText('a\u202eb\u202cc\u2066d')).toBe('a<U+202E>b<U+202C>c<U+2066>d')
  expect(visibleText('a\u200bb\u00a0c\ufeffd\u2028e\rf\u3164g\u{e0041}h\x1b')).toBe('a<U+200B>b<U+00A0>c<U+FEFF>d<U+2028>e<U+000D>f<U+3164>g<U+E0041>h<U+001B>')
})

it('leaves everything a person can see as it is', () => {
  const text = 'echo "ünïcode 日本語 שלום │ ✔ ⚠️" \\\n\t--flag=1'
  expect(visibleText(text)).toBe(text)
  expect(visibleText('a\ufe0fb')).toBe('a<U+FE0F>b')
  expect(visibleText(undefined)).toBe('')
})
