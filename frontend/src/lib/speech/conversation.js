import { reactive } from 'vue'
import { createInput } from './input.js'
import { SWITCHED_NOTE } from './sources.js'
import { browserOutput } from './output.js'
import { FIRST_PART, phrase, primary, speechOf } from './text.js'

// Conversation mode (docs/conversation-mode.md): listen, show what was understood, send it, wait for the
// agent's turn, read its answer, listen again. The microphone is open in `opening` and `listening` only,
// so the mode never hears itself.
//
//   notice -> opening -> listening -> transcribing -> confirm -> sending -> working -> speaking -> opening
//                                                                             attention     paused

export const COUNTDOWN_S = 4
// The conversation is read once a second: an idle report can overtake the last message, and the
// text shown at that moment can be what the agent wrote before a tool call.
const SETTLE_MS = 1500
// A message put into a running turn need not show up as one of its own.
const UNSEEN_MS = 5000
const NO_ANSWER_MS = 20000
const SILENT_ROUNDS = 2

const read = (store, key) => { try { return store?.getItem(key) } catch { return null } }
const write = (store, key, value) => { try { store?.setItem(key, value) } catch { /* Private mode: this visit only. */ } }

export function languageName(language) {
  try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(primary(language)) } catch { return language }
}

/**
 * @param sources 'browser' and 'hub' in the operator's order; a source that does not work gives way to the next
 * @param onSwitch (source): that one was given up
 * @param send    (text) -> Promise<boolean>: the composer's own send, queue included
 * @param toDraft (text): puts text into the composer's field
 */
export function createConversation({ sources, send, toDraft, onSwitch = () => {}, inputs = sources.map(createInput), output = browserOutput(), channel = openChannel() }) {
  const state = reactive({
    on: false, phase: 'off', text: '', left: null, note: '', spoken: '', rest: [], repeatable: false,
    language: read(localStore(), 'agenthub.conversationLanguage') || (typeof navigator === 'undefined' ? 'en' : navigator.language) || 'en',
    manual: read(localStore(), 'agenthub.conversationManual') === '1',
    aloud: read(localStore(), 'agenthub.conversationAloud') !== '0'
  })
  // What the session shows right now; see update().
  let seen = { turn: 'unknown', attention: null, answer: null, asked: -1, last: -1, queued: false }
  let baseline = -1, idleSince = 0, answerSince = 0, answerKey = '', announced = '', silent = 0
  let input = inputs[0], at = 0
  let controller = null, clock = null, timer = null, suspended = null, said = null, lock = null

  const notice = from => 'agenthub.conversationNotice.' + sources.slice(from).join('+')
  const prepareInputs = () => { for (const each of inputs.slice(at)) each.prepare() }
  const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'
  // Everything the phase before was doing ends here: a late result finds its signal aborted.
  function enter(phase) {
    controller?.abort()
    controller = new AbortController()
    clearInterval(clock); clearTimeout(timer)
    output.stop()
    state.phase = phase
    state.left = null
    return controller.signal
  }

  function start() {
    if (state.on) return
    const unavailable = input.unavailable()
    if (unavailable) { state.note = unavailable; return }
    Object.assign(state, { on: true, note: '', text: '', spoken: '', rest: [], repeatable: false })
    said = suspended = null
    announced = ''
    silent = 0
    if (read(sessionStore(), notice(at)) === 'accepted') begin()
    else enter('notice')
  }
  function accept() {
    // It named every place from here on, so none of them asks again.
    for (let i = at; i < sources.length; i++) write(sessionStore(), notice(i), 'accepted')
    begin()
  }
  // Inside the tap: phones allow neither sound nor speech otherwise.
  function begin() {
    // The next source too: a switch happens outside a tap, where a phone gives no sound.
    prepareInputs()
    output.prepare()
    channel?.claim()
    void keepAwake()
    void listen()
  }

  function stop(note = '') {
    if (!state.on) return
    enter('off')
    for (const each of inputs) each.close()
    void lock?.release?.()?.catch?.(() => {})
    lock = null
    Object.assign(state, { on: false, note, text: '', rest: [], spoken: '' })
  }
  function pause(note, resumeAt = null) {
    enter('paused')
    suspended = resumeAt
    state.note = note
  }

  async function listen() {
    const signal = enter('opening')
    state.text = ''
    try {
      const text = await input.listen({
        language: state.language, signal,
        onListening: () => { if (!signal.aborted) { state.phase = 'listening' } },
        onPartial: value => { if (!signal.aborted) state.text = value },
        onEnd: () => { if (!signal.aborted) state.phase = 'transcribing' }
      })
      if (signal.aborted) return
      silent = 0
      confirm(text)
    } catch (error) {
      if (signal.aborted) return
      if (error.silent) {
        silent += 1
        return silent < SILENT_ROUNDS ? void listen() : pause('Nothing was heard, so the microphone is off.')
      }
      silent = 0
      if (error.service && at + 1 < inputs.length) {
        onSwitch(sources[at])
        input = inputs[++at]
        state.note = SWITCHED_NOTE
        return void listen()
      }
      if (error.final) stop(error.message)
      else pause(error.message)
    }
  }

  function confirm(text, counting = true) {
    enter('confirm')
    state.text = text
    state.note = ''
    if (!counting || state.manual || hidden()) return
    state.left = COUNTDOWN_S
    clock = setInterval(() => { state.left -= 1; if (state.left <= 0) void submit() }, 1000)
  }
  // Somebody is looking at the text or reaching for a button: from now on only they send it.
  function hold() {
    if (state.phase !== 'confirm' || state.left === null) return
    clearInterval(clock)
    state.left = null
  }
  async function submit() {
    const text = state.text
    const signal = enter('sending')
    baseline = seen.last
    const sent = await Promise.resolve(send(text)).catch(() => false)
    if (signal.aborted) return
    // The composer keeps the text and says why.
    if (!sent) return stop('The message was not sent. It is in the message field.')
    waitForAnswer()
  }
  function waitForAnswer() {
    enter('working')
    idleSince = answerSince = 0
    answerKey = ''
    clock = setInterval(look, 500)
    look()
  }

  /** The session as the page knows it; called on every change. */
  function update(next) {
    seen = { ...seen, ...next }
    // Another conversation (cleared or switched): its messages count from the start again.
    if (seen.last < baseline) baseline = -1
    if (!state.on) return
    if (state.phase === 'attention' && seen.attention?.key !== announced) return waitForAnswer()
    // Answered: the next one is announced even if it is the same question again.
    if (!seen.attention) announced = ''
    // Nothing of what is being said gets lost to a notice.
    if (seen.attention && seen.attention.key !== announced && (['opening', 'listening'].includes(state.phase) && !state.text)) return void attend()
    if (state.phase === 'working') look()
  }
  function look() {
    if (state.phase !== 'working') return
    if (seen.attention) return void attend()
    const now = Date.now()
    if (seen.turn !== 'idle' || seen.queued) { idleSince = 0; return }
    idleSince ||= now
    const answer = seen.answer?.index > baseline ? seen.answer : null
    const key = answer ? `${answer.index}:${answer.text.length}` : ''
    if (key !== answerKey) { answerKey = key; answerSince = now }
    const settled = now - Math.max(idleSince, answerSince) >= SETTLE_MS
    // A phone may stop speech it starts in the background; the answer waits for the person.
    if (answer && settled && (seen.asked > baseline || now - idleSince >= UNSEEN_MS)) { if (!hidden()) void speak(answer.text) }
    else if (!answer && now - idleSince >= NO_ANSWER_MS) { state.note = 'The agent finished without a message.'; void listen() }
  }
  async function attend() {
    const { key, kind } = seen.attention
    enter('attention')
    if (key === announced) return
    announced = key
    const words = phrase(kind, state.language)
    if (state.aloud && words && !hidden()) await output.speak([words], state.language)
  }

  function speak(answer) {
    said = speechOf(answer, primary(state.language))
    state.repeatable = true
    state.note = ''
    return say(said.first, said.rest)
  }
  async function say(sentences, rest) {
    const signal = enter('speaking')
    state.rest = rest
    if (!state.aloud || !sentences.length) return void listen()
    const more = rest.length ? phrase('more', said.language) : ''
    const all = more ? [...sentences, more] : sentences
    const result = await output.speak(all, said.language, index => {
      if (!signal.aborted) { state.spoken = all[index]; suspended = { sentences: sentences.slice(index), rest } }
    })
    if (signal.aborted) return
    state.spoken = ''
    suspended = null
    if (result === 'no-voice') state.note = `No ${languageName(said.language)} voice on this device, so the answer is not read aloud. Add one in your system’s speech settings.`
    else if (result === 'failed') state.note = 'The answer could not be read aloud.'
    // The room has to go quiet first.
    timer = setTimeout(() => { if (!signal.aborted) void listen() }, 300)
  }
  function readOn() {
    let length = 0, count = 0
    const rest = [...state.rest]
    while (count < rest.length && (count === 0 || length + rest[count].length <= FIRST_PART)) length += rest[count++].length + 1
    void say(rest.slice(0, count), rest.slice(count))
  }

  function resume() {
    const from = suspended
    suspended = null
    state.note = ''
    silent = 0
    prepareInputs()
    if (from?.text) confirm(from.text, false)
    else if (from?.sentences) void say(from.sentences, from.rest)
    else if (from?.waiting) waitForAnswer()
    else void listen()
  }
  function shown() {
    if (!state.on) return
    // The system drops the lock with the page.
    if (!hidden()) { void keepAwake(); if (state.phase === 'working') look(); return }
    const note = 'Paused while this page was in the background.'
    if (state.phase === 'speaking') pause(note, suspended)
    else if (state.phase === 'confirm') hold()
    else if (['opening', 'listening'].includes(state.phase)) pause(note, state.text ? { text: state.text } : null)
  }
  /** The panel, and Stop with it, is behind another pane: nothing listens or speaks unseen. */
  function covered() {
    if (!state.on || ['notice', 'paused'].includes(state.phase)) return
    pause('Paused while the conversation was covered.', state.phase === 'speaking' ? suspended
      : ['working', 'sending', 'attention'].includes(state.phase) ? { waiting: true } : state.text ? { text: state.text } : null)
  }
  async function keepAwake() {
    try { lock = await navigator.wakeLock?.request('screen') } catch { /* Low battery, or not offered. */ }
    if (!state.on) { void lock?.release?.()?.catch?.(() => {}); lock = null }
  }
  channel?.onTaken(() => stop('Conversation mode went on in another tab.'))

  const store = (key, name, value, kept = value) => { state[name] = value; write(localStore(), 'agenthub.' + key, kept) }
  return {
    sources, state, start, accept, stop, hold, submit, listen: () => void listen(), readOn, resume, update, shown, covered,
    finish: () => input.finish(),
    repeat: () => void say(said.first, said.rest),
    edit() { const text = state.text; stop(); toDraft(text) },
    setLanguage(value) { store('conversationLanguage', 'language', value); if (['opening', 'listening'].includes(state.phase)) void listen() },
    setManual(value) { store('conversationManual', 'manual', value, value ? '1' : '0'); if (value) hold() },
    setAloud(value) { store('conversationAloud', 'aloud', value, value ? '1' : '0'); if (!value && state.phase === 'speaking') void listen() },
    dispose() { stop(); channel?.close() }
  }
}

const localStore = () => { try { return window.localStorage } catch { return null } }
const sessionStore = () => { try { return window.sessionStorage } catch { return null } }

// One microphone, one voice: the tab that started last has the conversation.
function openChannel() {
  if (typeof BroadcastChannel === 'undefined') return null
  const bus = new BroadcastChannel('agenthub-conversation')
  return {
    claim: () => bus.postMessage('taken'),
    onTaken(handler) { bus.onmessage = event => { if (event.data === 'taken') handler() } },
    close: () => bus.close()
  }
}
