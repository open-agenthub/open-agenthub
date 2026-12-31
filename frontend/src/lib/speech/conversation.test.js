// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { COUNTDOWN_S, createConversation } from './conversation.js'
import { SpeechError } from './input.js'

let conversation, input, output, send, toDraft, visibility
const tick = ms => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear(); sessionStorage.clear()
  sessionStorage.setItem('agenthub.conversationNotice.hub', 'accepted')
  visibility = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  input = { open: false, rounds: 0, unavailable: () => '', prepare: vi.fn(), close: vi.fn(), finish: vi.fn(),
    listen({ signal, onListening, onPartial, language }) {
      // The rule everything else rests on: no open microphone while a voice speaks.
      expect(output.speaking).toBe(false)
      Object.assign(input, { open: true, language, partial: onPartial, rounds: input.rounds + 1 })
      onListening()
      return new Promise((resolve, reject) => {
        const end = settle => value => { input.open = false; settle(value) }
        input.say = end(resolve); input.fail = end(reject)
        signal.addEventListener('abort', () => end(reject)(new DOMException('Aborted', 'AbortError')))
      })
    } }
  output = { speaking: false, spoken: [], result: null, prepare: vi.fn(), stop() { output.end?.('stopped') },
    speak(sentences, language, onSentence) {
      expect(input.open).toBe(false)
      output.spoken.push({ text: sentences.join(' '), language })
      if (output.result) return Promise.resolve(output.result)
      output.speaking = true
      output.at = onSentence
      onSentence?.(0)
      return new Promise(resolve => { output.end = value => { output.speaking = false; output.end = null; resolve(value) } })
    } }
  send = vi.fn(async () => true)
  toDraft = vi.fn()
  conversation = make()
})
afterEach(() => { conversation.dispose(); vi.restoreAllMocks(); vi.useRealTimers() })
const make = (channel = null) => createConversation({ sources: ['hub'], send, toDraft, inputs: [input], output, channel })
const phase = () => conversation.state.phase
const answered = (text, more = {}) => conversation.update({ turn: 'idle', asked: 1, last: 2, answer: { index: 2, text }, ...more })

async function say(text) {
  input.say(text)
  await tick(0)
}
async function toWorking(text = 'Run the tests') {
  conversation.update({ turn: 'idle', asked: -1, last: 0, answer: { index: 0, text: 'Earlier answer that must not be read again.' } })
  conversation.start()
  await say(text)
  await tick(COUNTDOWN_S * 1000)
}

it('goes round: listen, count down, send, wait, read, listen again', async () => {
  await toWorking()
  expect(send).toHaveBeenCalledExactlyOnceWith('Run the tests')
  expect(phase()).toBe('working')
  await tick(10000)
  expect(output.spoken).toEqual([])
  conversation.update({ turn: 'working', asked: 1, last: 1, answer: null })
  answered('The tests are green and it is done.')
  await tick(2500)
  expect(phase()).toBe('speaking')
  expect(output.spoken).toEqual([{ text: 'The tests are green and it is done.', language: 'en' }])
  output.end('done')
  await tick(300)
  expect(phase()).toBe('listening')
})

it('waits for the last message instead of reading what the agent wrote before a tool', async () => {
  await toWorking()
  conversation.update({ turn: 'idle', asked: 1, last: 2, answer: { index: 2, text: 'Let me look.' } })
  await tick(1000)
  conversation.update({ last: 4, answer: { index: 4, text: 'All done.' } })
  await tick(1000)
  expect(phase()).toBe('working')
  await tick(1500)
  expect(output.spoken[0].text).toBe('All done.')
})

it('sends nothing until the countdown is over, and any touch stops it for good', async () => {
  conversation.start()
  await say('Delete the branch')
  await tick(1000)
  expect(conversation.state.left).toBe(COUNTDOWN_S - 1)
  conversation.hold()
  await tick(60000)
  expect(phase()).toBe('confirm')
  expect(send).not.toHaveBeenCalled()
  void conversation.submit()
  await tick(0)
  expect(send).toHaveBeenCalledOnce()
})

it('edits into the field and discards into a new round', async () => {
  conversation.start()
  await say('Fix teh bug')
  conversation.edit()
  expect(toDraft).toHaveBeenCalledWith('Fix teh bug')
  expect(conversation.state.on).toBe(false)
  conversation.start()
  await say('no')
  conversation.listen()
  await tick(COUNTDOWN_S * 2000)
  expect(send).not.toHaveBeenCalled()
  expect(phase()).toBe('listening')
})

it('remembers "send only when I tap"', async () => {
  conversation.setManual(true)
  conversation.dispose()
  conversation = make()
  conversation.start()
  await say('Hello')
  await tick(60000)
  expect(conversation.state.left).toBeNull()
  expect(send).not.toHaveBeenCalled()
})

it('announces an approval once, listens to nothing and goes on when it was answered', async () => {
  await toWorking()
  const rounds = input.rounds
  conversation.update({ turn: 'waiting', attention: { kind: 'approval', key: 'p1' } })
  await tick(0)
  expect(phase()).toBe('attention')
  expect(output.spoken).toEqual([{ text: 'The agent needs your approval. Please decide on the screen.', language: 'en-US' }])
  output.end('done')
  await tick(30000)
  conversation.update({ attention: { kind: 'approval', key: 'p1' } })
  expect(output.spoken).toHaveLength(1)
  expect(input.rounds).toBe(rounds)
  conversation.update({ attention: { kind: 'question', key: 'q1' } })
  await tick(0)
  expect(output.spoken[1].text).toMatch(/question/)
  output.end('done')
  conversation.update({ turn: 'working', attention: null })
  expect(phase()).toBe('working')
  answered('Done.')
  await tick(3000)
  expect(phase()).toBe('speaking')
})

it('interrupts the answer to listen, and repeats it on request', async () => {
  await toWorking()
  answered('Everything is fine and the build is done.')
  await tick(3000)
  conversation.listen()
  await tick(0)
  expect(output.speaking).toBe(false)
  expect(phase()).toBe('listening')
  conversation.repeat()
  await tick(0)
  expect(input.open).toBe(false)
  expect(output.spoken).toHaveLength(2)
})

it('reads the beginning of a long answer, then goes on only when asked', async () => {
  await toWorking()
  answered('The build is green and the tests pass on every machine. '.repeat(40))
  await tick(3000)
  expect(output.spoken[0].text.length).toBeLessThan(750)
  expect(output.spoken[0].text).toMatch(/The rest is on the screen\.$/)
  output.end('done')
  await tick(300)
  expect(phase()).toBe('listening')
  const left = conversation.state.rest.length
  conversation.readOn()
  await tick(0)
  expect(conversation.state.rest.length).toBeLessThan(left)
  expect(output.spoken).toHaveLength(2)
})

it('says which voice is missing and goes on', async () => {
  output.result = 'no-voice'
  await toWorking()
  answered('Der Build ist grün und die Tests laufen.')
  await tick(3500)
  expect(phase()).toBe('listening')
  expect(conversation.state.note).toMatch(/^No German voice on this device/)
})

it('closes the microphone after two silent rounds', async () => {
  conversation.start()
  input.fail(new SpeechError('', { silent: true }))
  await tick(0)
  expect(phase()).toBe('listening')
  input.fail(new SpeechError('', { silent: true }))
  await tick(0)
  expect(phase()).toBe('paused')
  await tick(60000)
  expect(input.open).toBe(false)
  conversation.resume()
  expect(phase()).toBe('listening')
})

it('ends with the reason when the microphone is refused, and waits when it was lost', async () => {
  conversation.start()
  input.fail(new SpeechError('Microphone access denied.', { final: true }))
  await tick(0)
  expect(conversation.state).toMatchObject({ on: false, note: 'Microphone access denied.' })
  conversation.start()
  input.fail(new SpeechError('The microphone was disconnected.'))
  await tick(0)
  expect(conversation.state).toMatchObject({ on: true, phase: 'paused', note: 'The microphone was disconnected.' })
})

it('neither listens nor speaks nor sends in the background', async () => {
  const hide = value => { visibility = value ? 'hidden' : 'visible'; conversation.shown() }
  conversation.start()
  input.partial('Half a sent')
  hide(true)
  await tick(0)
  expect(input.open).toBe(false)
  hide(false)
  expect(phase()).toBe('paused')
  conversation.resume()
  expect(conversation.state).toMatchObject({ phase: 'confirm', text: 'Half a sent', left: null })
  await tick(60000)
  expect(send).not.toHaveBeenCalled()
  void conversation.submit()
  await tick(0)
  hide(true)
  answered('Finished while you were away and it is done.')
  await tick(60000)
  expect(output.spoken).toEqual([])
  hide(false)
  await tick(0)
  expect(phase()).toBe('speaking')
  hide(true)
  expect(output.speaking).toBe(false)
  hide(false)
  conversation.resume()
  await tick(0)
  expect(output.spoken).toHaveLength(2)
})

it('stops a countdown that runs when the page goes away', async () => {
  conversation.start()
  await say('Deploy')
  visibility = 'hidden'
  conversation.shown()
  await tick(60000)
  expect(send).not.toHaveBeenCalled()
})

it('pauses when a pane covers it and then still waits for the same answer', async () => {
  await toWorking()
  conversation.covered()
  answered('Done, and it is fine.')
  await tick(10000)
  expect(output.spoken).toEqual([])
  conversation.resume()
  await tick(3000)
  expect(phase()).toBe('speaking')
})

it('gives way to the tab that started last', async () => {
  let taken
  const channel = { claim: vi.fn(), onTaken: handler => { taken = handler }, close: vi.fn() }
  conversation.dispose()
  conversation = make(channel)
  conversation.start()
  expect(channel.claim).toHaveBeenCalledOnce()
  taken()
  await tick(0)
  expect(input.open).toBe(false)
  expect(conversation.state).toMatchObject({ on: false, note: 'Conversation mode went on in another tab.' })
})

it('keeps a message that was not sent, and ends', async () => {
  send.mockResolvedValue(false)
  await toWorking()
  expect(conversation.state.on).toBe(false)
  expect(conversation.state.note).toMatch(/not sent/)
})

it('waits for a queued message and for a turn that ends without words', async () => {
  await toWorking()
  conversation.update({ queued: true })
  await tick(60000)
  expect(phase()).toBe('working')
  conversation.update({ queued: false })
  await tick(21000)
  expect(conversation.state).toMatchObject({ phase: 'listening', note: 'The agent finished without a message.' })
})

it('forgets nothing it was told when reading aloud is off', async () => {
  conversation.setAloud(false)
  await toWorking()
  answered('Done, and it is fine.')
  await tick(3000)
  expect(output.spoken).toEqual([])
  expect(phase()).toBe('listening')
})

it('asks before the first use, per source, and opens nothing before the answer', () => {
  sessionStorage.clear()
  conversation.start()
  expect(phase()).toBe('notice')
  expect(input.rounds).toBe(0)
  expect(output.prepare).not.toHaveBeenCalled()
  conversation.accept()
  expect(input.prepare).toHaveBeenCalled()
  expect(output.prepare).toHaveBeenCalled()
  expect(phase()).toBe('listening')
  conversation.stop()
  conversation.start()
  expect(phase()).toBe('listening')
})

it('goes on with the next source when the first does not work, and never back', async () => {
  const other = { ...input, prepare: vi.fn(), close: vi.fn(), listen: vi.fn(() => new Promise(() => {})) }
  const onSwitch = vi.fn()
  conversation.dispose()
  conversation = createConversation({ sources: ['browser', 'hub'], onSwitch, send, toDraft, inputs: [input, other], output, channel: null })
  conversation.start()
  // The notice for both places is another one than for the hub alone, which was accepted above.
  expect(phase()).toBe('notice')
  conversation.accept()
  expect(other.prepare).toHaveBeenCalled()
  input.fail(new SpeechError('network', { service: true }))
  await tick(0)
  expect(onSwitch).toHaveBeenCalledExactlyOnceWith('browser')
  expect(other.listen).toHaveBeenCalledOnce()
  expect(conversation.state.note).toMatch(/now goes through this hub/)
  conversation.listen()
  expect(other.listen).toHaveBeenCalledTimes(2)
  conversation.stop()
  conversation.start()
  expect(phase()).toBe('opening')
})

it('stays with the only source when it fails', async () => {
  conversation.start()
  input.fail(new SpeechError('Transcription failed.', { service: true }))
  await tick(0)
  expect(conversation.state).toMatchObject({ phase: 'paused', note: 'Transcription failed.' })
})

it.each([['silent', { silent: true }], ['final', { final: true }]])('does not take a person who is %s for a broken service', async (_, kind) => {
  const other = { ...input, prepare() {}, close() {}, listen: vi.fn() }
  sessionStorage.setItem('agenthub.conversationNotice.browser+hub', 'accepted')
  conversation.dispose()
  conversation = createConversation({ sources: ['browser', 'hub'], send, toDraft, inputs: [input, other], output, channel: null })
  conversation.start()
  input.fail(new SpeechError('', kind))
  await tick(0)
  expect(other.listen).not.toHaveBeenCalled()
})
