// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { browserOutput, pickVoice } from './output.js'

const voice = (name, lang, localService = true, isDefault = false) => ({ name, lang, localService, default: isDefault })
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it('never picks a voice that sends the text away, however well it fits', () => {
  const list = [voice('Cloud Deutsch', 'de-DE', false, true), voice('English', 'en-US', true, true)]
  expect(pickVoice(list, 'de-DE')).toBeNull()
  expect(pickVoice([{ name: 'unknown', lang: 'de-DE' }], 'de')).toBeNull()
  expect(pickVoice([...list, voice('Anna', 'de_AT')], 'de-DE').name).toBe('Anna')
})

it('prefers the person’s region, then the system default', () => {
  const list = [voice('US', 'en-US'), voice('GB', 'en-GB'), voice('IN', 'en-IN', true, true)]
  expect(pickVoice(list, 'en', ['de-DE', 'en-GB']).name).toBe('GB')
  expect(pickVoice(list, 'en').name).toBe('IN')
})

function engine(voices, act = utterance => utterance.onend()) {
  const spoken = []
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(text) { this.text = text } })
  vi.stubGlobal('speechSynthesis', { getVoices: () => voices, cancel: vi.fn(), speak: utterance => { spoken.push(utterance); queueMicrotask(() => act(utterance)) },
    addEventListener() {}, removeEventListener() {} })
  window.speechSynthesis = globalThis.speechSynthesis
  return spoken
}

it('speaks every sentence with the one voice, and says why it cannot', async () => {
  const spoken = engine([voice('Anna', 'de-DE')])
  const output = browserOutput()
  expect(await output.speak(['Der Build ist grün.', 'Pull Request offen.'], 'de')).toBe('done')
  expect(spoken.map(item => [item.text, item.voice.name, item.lang])).toEqual([['Der Build ist grün.', 'Anna', 'de-DE'], ['Pull Request offen.', 'Anna', 'de-DE']])
  expect(await output.speak(['Hello'], 'en')).toBe('no-voice')
  expect(spoken).toHaveLength(2)
})

it('stops between sentences, and gives up on an engine that never answers', async () => {
  engine([voice('Anna', 'de-DE')], () => {})
  const output = browserOutput()
  const speaking = output.speak(['Eins.', 'Zwei.'], 'de')
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
  output.stop()
  expect(await speaking).toBe('stopped')
  vi.useFakeTimers()
  const silent = output.speak(['Eins.'], 'de')
  await vi.advanceTimersByTimeAsync(7000)
  expect(await silent).toBe('failed')
})

it('survives an engine that throws', async () => {
  engine([voice('Anna', 'de-DE')])
  window.speechSynthesis.speak = () => { throw new TypeError('voice') }
  expect(await browserOutput().speak(['Eins.'], 'de')).toBe('failed')
})
