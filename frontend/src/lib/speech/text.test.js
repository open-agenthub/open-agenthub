import { expect, it } from 'vitest'
import { FIRST_PART, languageOf, phrase, sentences, speechOf, spokenParagraphs } from './text.js'

it.each([
  ['Ich habe den Pull Request gemerged, der Build ist grün und das Deployment läuft.', 'de'],
  ['Fertig: Der Endpoint `/api/users` liefert jetzt Pagination. Performance, Caching und Error Handling sind mit Tests abgedeckt.', 'de'],
  ['Der Fix ist im Branch `feature/login`. Review, Merge und Release fehlen noch.', 'de'],
  ['The build is green and the tests pass.', 'en'],
  ['J’ai corrigé le bug, les tests sont verts et vous pouvez relire la PR.', 'fr'],
  ['Los tests pasan y el build está listo para el release.', 'es'],
  ['テストはすべて成功しました。PR を確認してください。', 'ja'],
  ['Тесты прошли, build готов.', 'ru']
])('names the language of %s', (text, language) => expect(languageOf(text, 'en')).toBe(language))

it('keeps the language the person speaks when the answer is too short to tell', () => {
  expect(languageOf('Erledigt.', 'de-DE')).toBe('de')
  expect(languageOf('OK', 'en-GB')).toBe('en')
  expect(languageOf('Deployment, Rollout, Monitoring: done.', 'de-DE')).toBe('de')
})

it('leaves out code, tables and addresses, and says so once in the answer’s language', () => {
  const text = spokenParagraphs(`## Ergebnis

Der **Fix** ist in \`auth.js\`, siehe [die Doku](https://example.com/a/b?c=d) oder https://docs.example.com/x/y. 🎉

\`\`\`js
const secret = 1
\`\`\`

\`\`\`sh
npm test
\`\`\`
| Test | Zeit |
|---|---|
| a | 1 |

- erster Punkt
- [x] zweiter *Punkt*

~~~mermaid
graph TD
~~~`, 'de')
  expect(text).toEqual(['Ergebnis.', 'Der Fix ist in auth.js, siehe die Doku oder docs.example.com.', 'Code ausgelassen.', 'Tabelle ausgelassen.', 'erster Punkt.', 'zweiter Punkt.', 'Diagramm ausgelassen.'])
  expect(text.join(' ')).not.toMatch(/secret|npm test|\*|`|#/)
})

it('keeps numbers, snake_case and an unclosed code block apart', () => {
  expect(spokenParagraphs('3 of 4 tests pass: my_test_name * 2', 'en')).toEqual(['3 of 4 tests pass: my_test_name * 2.'])
  expect(spokenParagraphs('Before.\n```\nnever read', 'en')).toEqual(['Before.', 'Code omitted.'])
})

it('speaks no markup', () => {
  expect(spokenParagraphs('Press <kbd>Enter</kbd>, then <<b>script>x and 1 < 2.', 'en').join(' ')).not.toMatch(/[<>]|kbd/)
})

it('says nothing of its own in a language it does not know', () => {
  expect(phrase('code', 'pl-PL')).toBe('')
  expect(spokenParagraphs('Gotowe.\n```\nx\n```', 'pl')).toEqual(['Gotowe.'])
})

it('splits into sentences no engine chokes on', () => {
  expect(sentences('One is done. Two is next! Three?', 'en')).toEqual(['One is done.', 'Two is next!', 'Three?'])
  const long = sentences('word '.repeat(200).trim(), 'en')
  expect(Math.max(...long.map(part => part.length))).toBeLessThanOrEqual(220)
  expect(long.join(' ')).toBe('word '.repeat(200).trim())
})

it('reads the beginning of a long answer and offers the rest, without losing a sentence', () => {
  const sentence = 'The tests are green and the build is ready for you to look at. '
  const { first, rest, language } = speechOf(sentence.repeat(40), 'de')
  expect(language).toBe('en')
  expect(first.join(' ').length).toBeLessThanOrEqual(FIRST_PART)
  expect(first.length + rest.length).toBe(40)
  expect(speechOf(sentence.repeat(12), 'en').rest).toEqual([])
})
