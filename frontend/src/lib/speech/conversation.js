import { reactive } from 'vue'
import { createInput } from './input.js'
import { SWITCHED, SWITCHED_NOTE } from './sources.js'
import { browserOutput } from './output.js'
import { FIRST_PART, phrase, primary, speechOf } from './text.js'

// Conversation mode (docs/conversation-mode.md): listen, show what was understood, send it, wait for the
// agent's turn, read its answer, listen again.
//
//   notice -> opening -> listening -> transcribing -> confirm -> sending -> working -> speaking -> opening
//                                                                             attention     paused
//
// Three rules, each kept in ONE place, because every shortcut around them opened a microphone or sent
// words nobody wanted:
//   openMicrophone()  alone calls input.listen()
//   sendWords()       alone calls send()
//   next()            alone decides what follows, from what is true now (blocker()) and what is still owed
//                     (`words`, `reading`, `waiting`), never from what the caller believed

export const COUNTDOWN_S = 4
// The conversation is read once a second: an idle report can overtake the last message, and the
// text shown at that moment can be what the agent wrote before a tool call.
const SETTLE_MS = 1500
// A message put into a running turn need not show up as one of its own.
const UNSEEN_MS = 5000
const NO_ANSWER_MS = 20000
const SILENT_ROUNDS = 2
export const HIDDEN_NOTE = 'Paused while this page was in the background.'
export const COVERED_NOTE = 'Paused while the conversation was covered.'

const read = (store, key) => { try { return store?.getItem(key) } catch { return null } }
const write = (store, key, value) => { try { store?.setItem(key, value) } catch { /* Private mode: this visit only. */ } }

export function languageName(language) {
  try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(primary(language)) } catch { return language }
}

/**
 * @param sources    'browser' and 'hub' in the operator's order; one that does not work gives way to the next, for good
 * @param onSwitch   (source): that one was given up
 * @param allowed    () -> boolean: this session is still the one it began in and takes messages
 * @param send       (text) -> Promise<true | 'draft' | false>: the composer's own send, queue included.
 *                   'draft': something was in the field, the words were added there. False: not sent, with
 *                   the words and the reason in the composer.
 * @param toDraft    (text): adds text to that session's message field
 * @param stopAgent  () ends the agent's turn
 */
export function createConversation({ sources, onSwitch = () => {}, send, toDraft, allowed = () => true, stopAgent = () => {},
  inputs = sources.map(createInput), output = browserOutput(), channel = openChannel() }) {
  const state = reactive({
    on: false, phase: 'off', text: '', left: null, note: '', spoken: '', rest: [], repeatable: false,
    language: read(localStore(), 'agenthub.conversationLanguage') || (typeof navigator === 'undefined' ? 'en' : navigator.language) || 'en',
    manual: read(localStore(), 'agenthub.conversationManual') === '1',
    aloud: read(localStore(), 'agenthub.conversationAloud') !== '0'
  })
  // What the session shows right now; see update().
  let seen = { turn: 'unknown', attention: null, answer: null, asked: -1, last: -1, queued: false, covered: false }
  // What is still owed to the person: words not sent yet ({ text, sure }), sentences not read yet
  // ({ sentences, rest }), an answer not here yet.
  let words = null, reading = null, waiting = false
  // The round was interrupted, even if what interrupted it is over by the time its words arrive.
  let cut = false
  let baseline = -1, idleSince = 0, answerSince = 0, answerKey = '', announced = '', silent = 0
  let at = 0, input = inputs[0]
  let controller = null, clock = null, timer = null, said = null, lock = null

  // The notice names every place from here on.
  const notice = from => 'agenthub.conversationNotice.' + sources.slice(from).join('+')
  // The next source too: a switch happens outside a tap, where a phone gives no sound.
  const prepareInputs = () => { for (const each of inputs.slice(at)) each.prepare() }
  const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'
  /** Why nothing may listen, count down or speak now; null when it may. */
  const blocker = () => !allowed() ? 'gone' : hidden() ? 'hidden' : seen.covered ? 'covered' : seen.attention ? 'attention' : null

  // Everything the phase before was doing ends here: a late result finds its signal aborted.
  function enter(phase) {
    controller?.abort()
    controller = new AbortController()
    clearInterval(clock); clearTimeout(timer)
    output.stop()
    state.phase = phase
    state.left = null
    state.spoken = ''
    return controller.signal
  }

  /** @param now what the session shows, as in update(): a question can wait already */
  function start(now = {}) {
    if (state.on) return
    const unavailable = input.unavailable()
    if (unavailable) { state.note = unavailable; return }
    Object.assign(state, { on: true, note: '', text: '', rest: [], repeatable: false })
    said = words = reading = null
    waiting = false
    announced = ''
    silent = 0
    seen = { ...seen, ...now }
    baseline = seen.last
    if (read(sessionStore(), notice(at)) === 'accepted') begin()
    else enter('notice')
  }
  function accept() {
    for (let i = at; i < sources.length; i++) write(sessionStore(), notice(i), 'accepted')
    begin()
  }
  // Inside the tap: phones allow neither sound nor speech otherwise.
  function begin() {
    prepareInputs()
    output.prepare()
    channel?.claim()
    void keepAwake()
    next()
  }

  /** Ends the mode. Words that were not sent go into the message field; only Discard drops them. */
  function stop(note = '') {
    if (!state.on) return
    const kept = words?.text || (['opening', 'listening'].includes(state.phase) ? state.text : '')
    enter('off')
    for (const each of inputs) each.close()
    void lock?.release?.()?.catch?.(() => {})
    lock = words = reading = null
    waiting = false
    Object.assign(state, { on: false, note, text: '', rest: [] })
    if (kept) toDraft(kept)
  }
  function pause(note) {
    enter('paused')
    state.text = ''
    state.note = note
  }

  /** What follows now. */
  function next() {
    if (!state.on) return
    const why = blocker()
    if (why === 'gone') return stop('The session takes no messages now.')
    if (why === 'hidden') return pause(HIDDEN_NOTE)
    if (why === 'covered') return pause(COVERED_NOTE)
    if (why === 'attention') return void attend()
    if (words) return confirm()
    if (reading) return void say()
    if (waiting) return waitForAnswer()
    void openMicrophone()
  }
  /** Something changed that may forbid what is going on. */
  function check() {
    const why = state.on && blocker()
    if (!why) return
    if (why === 'gone') return next()
    if (['notice', 'off'].includes(state.phase)) return
    // The microphone closes now; what was heard so far still arrives and next() finds it a place.
    if (['opening', 'listening', 'transcribing'].includes(state.phase)) cut = true
    if (['opening', 'listening'].includes(state.phase)) { state.phase = 'transcribing'; return input.suspend() }
    // These end by themselves within moments and then go through next().
    if (['transcribing', 'sending'].includes(state.phase)) return
    if (state.phase === 'paused') return why === 'attention' ? next() : undefined
    if (state.phase === 'attention') return why === 'attention' && seen.attention.key === announced ? undefined : next()
    // A question that arrives during an answer waits for its end.
    if (state.phase === 'speaking' && why === 'attention') return
    if (words) words.sure = false
    next()
  }

  async function openMicrophone() {
    if (!state.on || blocker()) return next()
    const signal = enter('opening')
    state.text = ''
    let heard = '', error = null
    cut = false
    try {
      heard = await input.listen({
        language: state.language, signal,
        onListening: () => { if (!signal.aborted && state.phase === 'opening') state.phase = 'listening' },
        onPartial: value => { if (!signal.aborted) state.text = value },
        onEnd: () => { if (!signal.aborted) state.phase = 'transcribing' }
      })
    } catch (failure) { error = failure; heard = failure.heard || '' }
    if (signal.aborted) return
    const switching = !!error?.service && at + 1 < inputs.length
    if (switching) { onSwitch(sources[at]); input = inputs[++at] }
    if (heard) {
      silent = 0
      // Cut off by an error or an interruption it may be half a sentence: only a hand sends that.
      words = { text: heard, sure: !error && !cut && !blocker() }
      state.note = error && !error.silent ? [error.message, switching ? SWITCHED : ''].filter(Boolean).join(' ') : ''
      return next()
    }
    if (error?.silent) {
      // Interrupted, or nothing to add to the turn that runs: neither is a silent round.
      if (cut || blocker() || waiting) return next()
      silent += 1
      return silent < SILENT_ROUNDS ? next() : pause('Nothing was heard, so the microphone is off.')
    }
    silent = 0
    if (switching) { state.note = SWITCHED_NOTE; return next() }
    if (blocker()) return next()
    if (error?.final) stop(error.message)
    else pause(error?.message || 'Nothing was heard.')
  }

  function confirm() {
    enter('confirm')
    state.text = words.text
    if (!words.sure || state.manual) return
    state.left = COUNTDOWN_S
    clock = setInterval(() => { state.left -= 1; if (state.left <= 0) void sendWords() }, 1000)
  }
  // Somebody is looking at the text or reaching for a button: from now on only they send it.
  function hold() {
    if (state.phase !== 'confirm' || state.left === null) return
    clearInterval(clock)
    words.sure = false
    state.left = null
  }
  async function sendWords() {
    if (state.phase !== 'confirm' || !words) return
    if (blocker()) return check()
    const { text } = words
    enter('sending')
    state.note = ''
    baseline = seen.last
    // No longer owed: from here on the composer has the words, also when it cannot send them.
    words = null
    const sent = await Promise.resolve(send(text)).catch(() => false)
    if (!state.on) return
    if (sent === 'draft') return stop('Something was already in the message field. Your words were added there and nothing was sent.')
    if (!sent) return stop('The message was not sent. It is in the message field.')
    waiting = true
    next()
  }
  function waitForAnswer() {
    const { text } = state
    enter('working')
    state.text = text
    idleSince = answerSince = 0
    answerKey = ''
    clock = setInterval(look, 500)
    look()
  }

  /** The session as the page knows it; called on every change. */
  function update(changes) {
    seen = { ...seen, ...changes }
    // Another conversation (cleared or switched): its messages count from the start again.
    if (seen.last < baseline) baseline = -1
    if (!state.on) return
    if (!seen.attention) {
      // The next one is announced even if it is the same question again.
      announced = ''
      // Somebody answered, so a turn goes on whose answer is still to come.
      if (state.phase === 'attention') { waiting ||= !reading; return next() }
    }
    check()
    if (state.phase === 'working') look()
  }
  function look() {
    if (state.phase !== 'working') return
    if (blocker()) return check()
    const now = Date.now()
    if (seen.turn !== 'idle' || seen.queued) { idleSince = 0; return }
    idleSince ||= now
    const answer = seen.answer?.index > baseline ? seen.answer : null
    const key = answer ? `${answer.index}:${answer.text.length}` : ''
    if (key !== answerKey) { answerKey = key; answerSince = now }
    const settled = now - Math.max(idleSince, answerSince) >= SETTLE_MS
    if (answer && settled && (seen.asked > baseline || now - idleSince >= UNSEEN_MS)) speak(answer.text)
    else if (!answer && now - idleSince >= NO_ANSWER_MS) { waiting = false; state.note = 'The agent finished without a message.'; next() }
  }
  async function attend() {
    const { key, kind } = seen.attention
    enter('attention')
    state.text = ''
    if (key === announced) return
    announced = key
    const notice = phrase(kind, state.language)
    if (state.aloud && notice) await output.speak([notice], state.language)
  }

  function speak(answer) {
    waiting = false
    baseline = seen.last
    said = speechOf(answer, primary(state.language))
    state.repeatable = true
    state.note = ''
    reading = { sentences: said.first, rest: said.rest }
    next()
  }
  async function say() {
    const { sentences, rest } = reading
    const signal = enter('speaking')
    state.rest = rest
    if (!state.aloud || !sentences.length) { reading = null; return next() }
    const more = rest.length ? phrase('more', said.language) : ''
    const all = more ? [...sentences, more] : sentences
    const result = await output.speak(all, said.language, index => {
      if (!signal.aborted) { state.spoken = all[index]; reading = { sentences: sentences.slice(index), rest } }
    })
    if (signal.aborted) return
    state.spoken = ''
    reading = null
    if (result === 'no-voice') state.note = `No ${languageName(said.language)} voice on this device, so the answer is not read aloud. Add one in your system’s speech settings.`
    else if (result === 'failed') state.note = 'The answer could not be read aloud.'
    // The room has to go quiet first.
    timer = setTimeout(() => { if (!signal.aborted) next() }, 300)
  }
  function readOn() {
    let length = 0, count = 0
    const rest = [...state.rest]
    while (count < rest.length && (count === 0 || length + rest[count].length <= FIRST_PART)) length += rest[count++].length + 1
    reading = { sentences: rest.slice(0, count), rest: rest.slice(count) }
    next()
  }

  /** A hand asks to speak now: instead of the answer being read, or while the agent still works. */
  function listen() {
    reading = words = null
    state.note = ''
    void openMicrophone()
  }
  function resume() {
    state.note = ''
    silent = 0
    prepareInputs()
    next()
  }
  function shown() {
    if (!state.on) return
    // The system drops the lock with the page.
    if (hidden()) check()
    else void keepAwake()
  }
  async function keepAwake() {
    try { lock = await navigator.wakeLock?.request('screen') } catch { /* Low battery, or not offered. */ }
    if (!state.on) { void lock?.release?.()?.catch?.(() => {}); lock = null }
  }
  channel?.onTaken(() => stop('Conversation mode went on in another tab.'))

  const store = (key, name, value, kept = value) => { state[name] = value; write(localStore(), 'agenthub.' + key, kept) }
  return {
    sources, state, start, accept, stop, hold, listen, readOn, resume, update, shown,
    submit: () => sendWords(),
    finish: () => input.finish(),
    repeat() { reading = { sentences: said.first, rest: said.rest }; next() },
    edit: () => stop(),
    endTurn() { waiting = false; pause('You stopped the agent.'); void stopAgent() },
    setLanguage(value) { store('conversationLanguage', 'language', value); if (['opening', 'listening'].includes(state.phase)) void openMicrophone() },
    setManual(value) { store('conversationManual', 'manual', value, value ? '1' : '0'); if (value) hold() },
    setAloud(value) { store('conversationAloud', 'aloud', value, value ? '1' : '0'); if (!value && state.phase === 'speaking') { reading = null; next() } },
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
