// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import ConversationPanel from '../../components/workspace/ConversationPanel.vue'
import { COUNTDOWN_S, createConversation } from './conversation.js'
import { SpeechError } from './input.js'

let conversation, input, output, send, toDraft, visibility, allowed, taken
const tick = ms => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear(); sessionStorage.clear()
  sessionStorage.setItem('agenthub.conversationNotice.hub', 'accepted')
  visibility = 'visible'
  allowed = true
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  input = { open: false, rounds: 0, unavailable: () => '', prepare: vi.fn(), close: vi.fn(), finish: vi.fn(),
    listen({ signal, onListening, onPartial, onVoice, onEnd, language }) {
      // The rule everything else rests on: no open microphone while a voice speaks.
      expect(output.speaking).toBe(false)
      Object.assign(input, { open: true, language, heard: '', rounds: input.rounds + 1, ready: onListening, ended() { input.recorded = true; onEnd() }, recorded: false })
      input.voice = onVoice
      input.partial = value => { input.heard = value; onPartial(value) }
      if (!input.asks) onListening()
      return new Promise((resolve, reject) => {
        const end = settle => value => { input.open = false; settle(value) }
        input.say = end(resolve); input.fail = end(reject)
        // Like the real ones: closed at once, the words so far come along.
        // A finished recording is still transcribed; only its microphone goes.
        input.suspend = () => { if (input.recorded) input.open = false; else input.fail(new SpeechError('', { silent: true, heard: input.heard })) }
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
  // Loaded and empty, as a new session is.
  conversation.update({ loaded: true })
})
afterEach(() => { conversation.dispose(); vi.restoreAllMocks(); vi.useRealTimers() })
const make = (channel = null) => createConversation({ sources: ['hub'], allowed: () => allowed, send, toDraft, inputs: [input], output, channel })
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
  expect(phase()).toBe('paused')
  conversation.resume()
  await tick(3000)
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
  conversation.update({ covered: true })
  answered('Done, and it is fine.')
  await tick(10000)
  expect(output.spoken).toEqual([])
  conversation.update({ covered: false })
  conversation.resume()
  await tick(3000)
  expect(phase()).toBe('speaking')
})

it('gives way to the tab that started last', async () => {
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

it('puts words back into the field that something else was in, and says that nothing was sent', async () => {
  send.mockResolvedValue('draft')
  await toWorking()
  expect(conversation.state.on).toBe(false)
  expect(conversation.state.note).toMatch(/added there and nothing was sent/)
})

it('sends words from before an error only by hand', async () => {
  conversation.start()
  input.fail(new SpeechError('Speech recognition was cut off.', { heard: 'Delete the' }))
  await tick(60000)
  expect(conversation.state).toMatchObject({ phase: 'confirm', text: 'Delete the', left: null, note: 'Speech recognition was cut off.' })
  expect(send).not.toHaveBeenCalled()
})

it('keeps the words over an approval and hands them back for a tap', async () => {
  conversation.start()
  await say('Then deploy it')
  await tick(1000)
  conversation.update({ turn: 'waiting', attention: { kind: 'approval', key: 'p1' } })
  await tick(10000)
  expect(phase()).toBe('attention')
  conversation.update({ turn: 'working', attention: null })
  await tick(10000)
  expect(conversation.state).toMatchObject({ phase: 'confirm', text: 'Then deploy it', left: null })
  expect(send).not.toHaveBeenCalled()
})

it('begins with the question that waits already, and never reads an answer from before', async () => {
  conversation.start({ turn: 'waiting', attention: { kind: 'approval', key: 'p1' }, last: 7, answer: { index: 7, text: 'Old answer, and it is long gone.' }, asked: 3 })
  await tick(0)
  expect(phase()).toBe('attention')
  expect(input.rounds).toBe(0)
  output.end('done')
  conversation.update({ turn: 'idle', attention: null })
  await tick(10000)
  expect(output.spoken).toHaveLength(1)
})

it('stops the agent, not the mode, on request', async () => {
  const stopAgent = vi.fn()
  conversation.dispose()
  conversation = createConversation({ sources: ['hub'], send, toDraft, stopAgent, inputs: [input], output, channel: null })
  await toWorking()
  conversation.endTurn()
  expect(stopAgent).toHaveBeenCalledOnce()
  expect(conversation.state).toMatchObject({ on: true, phase: 'paused' })
})

it('announces the countdown while it is on the screen, and that it stopped', async () => {
  const panel = mount(ConversationPanel, { props: { conversation, sources: ['hub'] }, attachTo: document.body })
  const status = () => panel.get('[data-conversation-status]').text()
  conversation.start()
  await tick(0)
  await say('Run the tests')
  expect(conversation.state.left).toBe(COUNTDOWN_S)
  expect(status()).toBe('You said: Run the tests. It is sent in 4 seconds. Press any key here to stop that.')
  await tick(1000)
  expect(status()).toMatch(/in 4 seconds/)
  conversation.hold()
  await tick(0)
  expect(status()).toBe('The countdown stopped. Nothing is sent until you select Send now.')
  conversation.listen()
  await tick(0)
  conversation.setManual(true)
  await say('Again')
  expect(status()).toBe('You said: Again. Select Send now to send it.')
  panel.unmount()
})

it.each([['hidden', { hide: true }], ['covered', { covered: true }], ['a question', { attention: { kind: 'question', key: 'q' }, turn: 'waiting' }]])(
  'lets no tap around the gates: %s, not yet reported to the mode', async (_, { hide, ...now }) => {
    // The page can change between two reports; a tap or a changed option asks again itself.
    conversation.start()
    await say('Go')
    if (hide) visibility = 'hidden'
    else conversation.update(now)
    await conversation.submit()
    expect(send).not.toHaveBeenCalled()
    conversation.listen()
    conversation.setLanguage('fr')
    await tick(60000)
    expect(input.open).toBe(false)
    expect(input.rounds).toBe(1)
  })

it('stays paused until Continue, whatever happens before it', async () => {
  const hide = value => { visibility = value ? 'hidden' : 'visible'; conversation.shown() }
  // Hidden and shown again before the late, empty end of the recording.
  conversation.start()
  input.ended()
  hide(true); hide(false)
  input.fail(new SpeechError('', { silent: true }))
  await tick(60000)
  expect(phase()).toBe('paused')
  // A question comes and goes meanwhile.
  conversation.update({ turn: 'waiting', attention: { kind: 'approval', key: 'p1' } })
  await tick(0)
  expect(phase()).toBe('attention')
  output.end('done')
  conversation.update({ turn: 'idle', attention: null })
  await tick(60000)
  expect(phase()).toBe('paused')
  for (const tap of ['listen', 'repeat', 'readOn', 'submit']) await conversation[tap]()
  await tick(60000)
  expect(input.rounds).toBe(1)
  conversation.resume()
  expect(phase()).toBe('working')
})

it.each([['End', () => conversation.stop()], ['another language', () => conversation.setLanguage('fr')]])('keeps the words on the screen over %s', async (name, act) => {
  conversation.start()
  input.partial('Half a sentence')
  if (name === 'End') input.ended()
  act()
  await tick(60000)
  expect(send).not.toHaveBeenCalled()
  if (name === 'End') expect(toDraft).toHaveBeenCalledExactlyOnceWith('Half a sentence')
  else expect(conversation.state).toMatchObject({ phase: 'confirm', text: 'Half a sentence', left: null, language: 'fr' })
})

// ---------------------------------------------------------------- every state x every interruption

const WORDS = 'Do it'
const STATES = {
  notice: () => { sessionStorage.clear(); conversation.start() },
  opening: () => { input.asks = true; conversation.start() },
  listening: () => conversation.start(),
  'listening, words so far': () => { conversation.start(); input.partial(WORDS) },
  'listening, second silent round': async () => { conversation.start(); input.fail(new SpeechError('', { silent: true })); await tick(0) },
  transcribing: () => { conversation.start(); input.ended() },
  'counting down': async () => { conversation.start(); await say(WORDS) },
  'waiting for a tap': async () => { conversation.start(); await say(WORDS); conversation.hold() },
  sending: async () => { send.mockImplementation(() => new Promise(resolve => { input.sent = resolve })); conversation.start(); await say(WORDS); void conversation.submit() },
  working: () => toWorking(WORDS),
  speaking: async () => { await toWorking(WORDS); answered('Done, and it is fine.'); await tick(3000) },
  'between answer and microphone': async () => { await toWorking(WORDS); answered('Done, and it is fine.'); await tick(3000); output.end('done'); await tick(100) },
  attention: async () => { await toWorking(WORDS); conversation.update({ turn: 'waiting', attention: { kind: 'question', key: 'q0' } }) },
  paused: async () => { conversation.start(); input.fail(new SpeechError('Lost.')); await tick(0) }
}
const ENDS = ['session change', 'share withdrawn', 'unmount', 'second tab']
const EVENTS = {
  hidden: () => { visibility = 'hidden'; conversation.shown() },
  covered: () => conversation.update({ covered: true }),
  approval: () => conversation.update({ turn: 'waiting', attention: { kind: 'approval', key: 'p1' } }),
  error: () => input.fail?.(new SpeechError('network', { heard: input.heard })),
  'session change': () => { allowed = false; conversation.dispose() },
  'share withdrawn': () => { allowed = false; conversation.update({}) },
  unmount: () => conversation.dispose(),
  'second tab': () => taken()
}
const table = Object.keys(STATES).flatMap(state => Object.keys(EVENTS).map(event => [state, event]))

it.each(table)('%s, then %s: no open microphone, nothing sent, nothing lost', async (state, event) => {
  conversation.dispose()
  conversation = make({ claim() {}, onTaken: handler => { taken = handler }, close() {} })
  await STATES[state]()
  const before = send.mock.calls.length, spoken = output.spoken.length
  const owed = ['listening, words so far', 'counting down', 'waiting for a tap'].includes(state)
  const errorEndsRound = event === 'error' && ['opening', 'listening', 'listening, words so far', 'listening, second silent round', 'transcribing'].includes(state)
  if (event === 'error' && !errorEndsRound) return
  EVENTS[event]()
  // At once, not after the next result.
  expect(input.open).toBe(false)
  // What was on its way still arrives, also in the worst order.
  await tick(0)
  input.sent?.(true)
  if (state === 'transcribing' && event !== 'error') input.say?.(WORDS)
  await tick(0)
  input.ready?.()
  answered('Late, and it is done now.')
  if (event === 'approval') conversation.update({ turn: 'waiting' })
  await tick(60000)
  expect(input.open).toBe(false)
  expect(send).toHaveBeenCalledTimes(before)
  // An approval is announced; an answer that was being read may end first. Nothing else speaks.
  if (event !== 'approval') expect(output.spoken.length).toBe(spoken)
  expect(output.speaking && event !== 'approval').toBe(false)
  if (ENDS.includes(event)) {
    expect(conversation.state.on).toBe(false)
    if (owed) expect(toDraft).toHaveBeenCalledExactlyOnceWith(WORDS)
    return
  }
  // Back again: the words are still there and wait for a hand.
  if (!owed && state !== 'transcribing' || event === 'error' && !owed) return
  visibility = 'visible'
  conversation.update({ covered: false, attention: null, turn: 'idle' })
  if (phase() === 'paused') conversation.resume()
  await tick(60000)
  expect(conversation.state).toMatchObject({ phase: 'confirm', text: WORDS, left: null })
  expect(send).toHaveBeenCalledTimes(before)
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

it('keeps words from before the service broke for a tap, and says where the next ones go', async () => {
  const other = { ...input, prepare() {}, close() {}, listen: vi.fn(() => new Promise(() => {})) }
  sessionStorage.setItem('agenthub.conversationNotice.browser+hub', 'accepted')
  conversation.dispose()
  conversation = createConversation({ sources: ['browser', 'hub'], send, toDraft, inputs: [input, other], output, channel: null })
  conversation.start()
  input.fail(new SpeechError('Cut off.', { heard: 'Delete the', service: true }))
  await tick(60000)
  expect(conversation.state).toMatchObject({ phase: 'confirm', text: 'Delete the', left: null })
  expect(conversation.state.note).toMatch(/^Cut off\. .*through this hub/)
  expect(send).not.toHaveBeenCalled()
  expect(other.listen).not.toHaveBeenCalled()
})

it('does not switch the microphone on again in a hidden page', async () => {
  const other = { ...input, prepare() {}, close() {}, listen: vi.fn(() => new Promise(() => {})) }
  sessionStorage.setItem('agenthub.conversationNotice.browser+hub', 'accepted')
  conversation.dispose()
  conversation = createConversation({ sources: ['browser', 'hub'], send, toDraft, inputs: [input, other], output, channel: null })
  conversation.start()
  visibility = 'hidden'
  input.fail(new SpeechError('network', { service: true }))
  await tick(60000)
  expect(other.listen).not.toHaveBeenCalled()
  expect(phase()).toBe('paused')
})

it('reads the answer once, whatever Claude Code adds around it', async () => {
  const { finalAnswer, lastAsked } = await import('./final-answer.js')
  const log = [['assistant', 'Earlier.']].map(([role, text], index) => ({ role, text, index }))
  const show = (turn, ...lines) => {
    for (const [role, text] of lines) log.push({ role, text, index: log.length })
    conversation.update({ turn, asked: lastAsked(log), last: log.length - 1, answer: finalAnswer(log) })
  }
  show('idle')
  conversation.start()
  await say('Run the tests')
  await tick(COUNTDOWN_S * 1000)
  // The task ends right after the answer, before it is read.
  show('idle', ['user', 'Run the tests'], ['assistant', 'They run in the background.'], ['note', 'Background task finished: tests'])
  await tick(2000)
  expect(output.spoken.map(part => part.text)).toEqual(['They run in the background.'])
  output.end('done')
  await tick(300)
  expect(phase()).toBe('listening')
  // Claude Code starts a turn of its own: the round goes on, and no old answer is read again.
  show('working', ['note', 'System message'])
  await say('And the build?')
  await tick(COUNTDOWN_S * 1000)
  show('idle', ['assistant', 'All tests pass.'], ['fleet', 'Report'])
  await tick(30000)
  expect(conversation.state.on).toBe(true)
  expect(send).toHaveBeenCalledTimes(2)
  expect(output.spoken.map(part => part.text).join(' ')).not.toMatch(/Background task|System message|Report|background\. .*background\./)
  expect(output.spoken.at(-1).text).toBe('All tests pass.')
})

// An answer nobody asked for in this moment: a background task ended, and the agent went on by itself.
async function later() {
  const { finalAnswer, lastAsked } = await import('./final-answer.js')
  const log = []
  const show = (turn, ...lines) => {
    for (const [role, text] of lines) log.push({ role, text, index: log.length })
    conversation.update({ turn, asked: lastAsked(log), last: log.length - 1, answer: finalAnswer(log) })
  }
  show('idle', ['user', 'Old question'], ['assistant', 'Old answer.'])
  conversation.start()
  await say('Run the tests')
  await tick(COUNTDOWN_S * 1000)
  show('working', ['user', 'Run the tests'], ...Array.from({ length: 50 }, (_, i) => [['tool', 'Bash ' + i], ['note', 'Background task ' + i], ['fleet', 'Report ' + i]]).flat())
  show('idle', ['assistant', 'Tests started.'])
  await tick(2000)
  expect(said()).toEqual(['Tests started.'])
  output.end('done')
  await tick(300)
  expect(phase()).toBe('listening')
  return { show, done: () => show('idle', ['note', 'Task finished'], ['assistant', 'All tests passed.']) }
}
const said = () => output.spoken.map(part => part.text)

it('reads an answer that comes by itself, once, and listens again', async () => {
  const { show, done } = await later()
  show('working', ['note', 'Task finished'])
  await tick(3000)
  expect(phase()).toBe('listening')
  done()
  await tick(1000)
  expect(said()).toEqual(['Tests started.'])
  await tick(1000)
  expect(phase()).toBe('speaking')
  expect(input.open).toBe(false)
  output.end('done')
  await tick(300)
  expect(phase()).toBe('listening')
  await tick(5000)
  show('idle', ['note', 'System message'])
  await tick(5000)
  expect(said()).toEqual(['Tests started.', 'All tests passed.'])
  expect(send).toHaveBeenCalledOnce()
})

it('does not read what is not finished, and of several only the newest', async () => {
  const { show, done } = await later()
  done()
  await tick(1000)
  show('working', ['note', 'Task two'], ['assistant', 'Let me look.'], ['tool', 'cat'])
  await tick(5000)
  expect(said()).toEqual(['Tests started.'])
  show('idle', ['assistant', 'The build is green.'])
  await tick(2000)
  expect(said()).toEqual(['Tests started.', 'The build is green.'])
})

it.each([
  ['a sound before there are words', () => input.voice(true)],
  ['words that are recognised', () => input.partial('And what')]
])('never cuts the person off: %s', async (_, speak) => {
  const { show, done } = await later()
  speak()
  done()
  await tick(5000)
  expect(phase()).toBe('listening')
  await say('And what about the build?')
  expect(phase()).toBe('confirm')
  await tick(3000)
  expect(said()).toEqual(['Tests started.'])
  // Sent: the late answer stays in the chat, and the new one is read.
  await tick(COUNTDOWN_S * 1000)
  show('idle', ['user', 'And what about the build?'], ['assistant', 'It is green.'])
  await tick(2000)
  expect(said()).toEqual(['Tests started.', 'It is green.'])
})

it('reads it after words that were discarded, or a sound that was no speech', async () => {
  const { done } = await later()
  input.voice(true)
  done()
  await tick(5000)
  input.voice(false)
  await tick(500)
  expect(said().at(-1)).toBe('All tests passed.')
  output.end('done')
  await tick(300)
  const second = await (async () => { conversation.dispose(); output.spoken = []; conversation = make(); return later() })()
  await say('Never mind')
  second.done()
  await tick(2000)
  expect(phase()).toBe('confirm')
  conversation.listen()
  await tick(500)
  expect(said().at(-1)).toBe('All tests passed.')
})

it('reads it while the microphone rests after silence, and leaves it closed', async () => {
  const { done } = await later()
  for (let i = 0; i < 2; i++) { input.fail(new SpeechError('Nothing was heard.', { silent: true })); await tick(0) }
  expect(phase()).toBe('paused')
  done()
  await tick(2000)
  expect(said().at(-1)).toBe('All tests passed.')
  output.end('done')
  await tick(5000)
  expect([phase(), input.open]).toEqual(['paused', false])
  expect(conversation.state.note).toMatch(/Nothing was heard/)
})

it('can be interrupted there as anywhere', async () => {
  const { done } = await later()
  for (let i = 0; i < 2; i++) { input.fail(new SpeechError('Nothing was heard.', { silent: true })); await tick(0) }
  done()
  await tick(2000)
  conversation.listen()
  await tick(0)
  expect([phase(), input.open]).toEqual(['listening', true])
})

it('stays silent in a hidden page and reads it after Continue', async () => {
  const { done } = await later()
  visibility = 'hidden'
  conversation.shown()
  done()
  await tick(60000)
  visibility = 'visible'
  conversation.shown()
  await tick(5000)
  expect(said()).toEqual(['Tests started.'])
  conversation.resume()
  await tick(0)
  expect(said()).toEqual(['Tests started.', 'All tests passed.'])
  expect(input.open).toBe(false)
})

it('reads nothing from before: loaded late, read again, cleared, or another conversation', async () => {
  conversation.update({ loaded: false })
  const old = (last, more = {}) => conversation.update({ loaded: true, turn: 'idle', asked: 0, last, answer: { index: last, text: 'Old answer.' }, ...more })
  conversation.start()
  await tick(1000)
  old(7, { log: 'a' })
  await tick(5000)
  conversation.update({ last: -1, answer: null, log: null, loaded: false })
  await tick(1000)
  old(7, { log: 'a' })
  await tick(5000)
  old(3)
  await tick(5000)
  old(9, { log: 'b' })
  await tick(5000)
  expect(said()).toEqual([])
  expect(phase()).toBe('listening')
  // What comes without a connection is still new.
  conversation.update({ last: -1, answer: null, log: null, loaded: false })
  await tick(1000)
  conversation.update({ loaded: true, turn: 'idle', last: 11, answer: { index: 11, text: 'New answer.' }, log: 'b' })
  await tick(2000)
  expect(said()).toEqual(['New answer.'])
})

it('reads nothing later when answers are not read aloud, also after that is switched on', async () => {
  const { done } = await later()
  conversation.setAloud(false)
  done()
  await tick(5000)
  expect(phase()).toBe('listening')
  conversation.setAloud(true)
  await tick(5000)
  expect(said()).toEqual(['Tests started.'])
})

it('knows the conversation again after a gap, and another one from it', async () => {
  const old = (last, log) => conversation.update({ loaded: true, turn: 'idle', asked: 0, last, answer: { index: last, text: 'Old answer.' }, log })
  const gap = async () => { conversation.update({ last: -1, asked: -1, answer: null, log: null, loaded: false }); await tick(1000) }
  old(7, 'a')
  conversation.start()
  await gap()
  old(9, 'b')
  await tick(5000)
  expect(said()).toEqual([])
  // Muted before the gap, not any more before it comes back.
  conversation.setAloud(false)
  await gap()
  conversation.setAloud(true)
  old(9, 'b')
  await tick(5000)
  expect(said()).toEqual([])
  // Asked, and the question is not in the conversation yet: the old answer is no answer to it.
  await say('Run the tests')
  await tick(COUNTDOWN_S * 1000)
  await gap()
  old(9, 'b')
  await tick(8000)
  expect(said()).toEqual([])
  conversation.update({ turn: 'idle', asked: 10, last: 11, answer: { index: 11, text: 'New answer.' }, log: 'b' })
  await tick(2000)
  expect(said()).toEqual(['New answer.'])
})

it('does not take what loads late for an answer, not even to a question', async () => {
  conversation.update({ loaded: false })
  conversation.start()
  await say('Run the tests')
  await tick(COUNTDOWN_S * 1000)
  conversation.update({ loaded: true, turn: 'idle', asked: 0, last: 1, answer: { index: 1, text: 'Old answer.' }, log: 'a' })
  await tick(8000)
  expect(said()).toEqual([])
  conversation.update({ turn: 'idle', asked: 2, last: 3, answer: { index: 3, text: 'Tests started.' } })
  await tick(2000)
  expect(said()).toEqual(['Tests started.'])
})

it('reads the first answer of a new session', async () => {
  conversation.start()
  await say('Run the tests')
  await tick(COUNTDOWN_S * 1000)
  conversation.update({ turn: 'idle', asked: 0, last: 1, answer: { index: 1, text: 'Tests started.' }, log: 'a' })
  await tick(2000)
  expect(said()).toEqual(['Tests started.'])
})
