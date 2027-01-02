// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../../api.js'
import { createConversation, mayListen } from './conversation.js'
import { browserInput, serverInput } from './input.js'

// Random orders of everything that can happen, over the real input sources and a stand-in browser. After
// each step the facts are looked at from outside: what is live, what was sent, what may be. Set SEED to
// repeat one run, RUNS for more of them.
const RUNS = Number(process.env.RUNS || 700), STEPS = 90

function random(seed) {
  return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
}
let world
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => world.visible ? 'visible' : 'hidden')
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete window.SpeechRecognition; delete window.AudioContext })

function browser() {
  const { live, pending } = world
  const stream = () => { const track = { stop: () => live.delete(track), addEventListener(_, handler) { track.unplug = handler } }; live.add(track); return { getTracks: () => [track], getAudioTracks: () => [track] } }
  vi.stubGlobal('navigator', { language: 'en-US', languages: ['en-US'], mediaDevices: { getUserMedia: () => new Promise((resolve, reject) => {
    pending.push(() => { if (world.next() < 0.9) resolve(stream()); else reject(Object.assign(new Error(), { name: 'NotFoundError' })) })
  }) } })
  // Live from start() to its end, not only to the end of speech: nothing says when an engine lets go.
  window.SpeechRecognition = class {
    constructor() { world.engine = this }
    start() { live.add(this) }
    stop() { live.delete(this); pending.push(() => this.onend?.()) }
    abort() { live.delete(this) }
  }
  vi.stubGlobal('MediaRecorder', window.MediaRecorder = class {
    static isTypeSupported() { return true }
    state = 'inactive'
    start() { this.state = 'recording'; world.recorder = this }
    stop() { this.state = 'inactive'; pending.push(() => { this.ondataavailable?.({ data: new Blob(['a']) }); this.onstop?.() }) }
  })
  window.AudioContext = class {
    resume() { return Promise.resolve() } close() { return Promise.resolve() }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createAnalyser() { return { getFloatTimeDomainData: samples => samples.fill(world.level) } }
  }
  vi.spyOn(api, 'transcribe').mockImplementation(() => new Promise((resolve, reject) => pending.push(() => { const luck = world.next(); if (luck < 0.8) resolve(world.text()); else if (luck < 0.9) resolve(''); else reject(new Error()) })))
}

async function run(sources, seed) {
  const mode = sources.join('+')
  const next = random(seed), pick = list => list[Math.floor(next() * list.length)]
  let count = 0
  world = { visible: true, covered: false, allowed: true, attention: null, live: new Set(), pending: [], level: 0.001, text: () => 'words ' + ++count, asked: 0, latched: false, tainted: false, log: 'log 0', answer: null, gap: false, start: -1, next }
  browser()
  const sent = [], delivered = new Set(), drafts = [], log = []
  // Every answer there ever was, with the conversation it is in and what was there when the mode started.
  const answers = new Map()
  const answer = more => { const id = 'Answer ' + answers.size; answers.set(id, { log: world.log, index: last, start: world.start, ...more }); world.answer = { index: last, text: `${id}. ` + 'It is done and the build is fine. '.repeat(pick([1, 60])) } }
  let speaking = null, last = -1, tapped = false, taken
  const output = { prepare() {}, stop() { speaking?.('stopped'); speaking = null }, speak: sentences => {
    for (const id of sentences.join(' ').match(/Answer \d+/g) || []) {
      const answer = answers.get(id)
      if (!answer.read && (answer.old || answer.log !== world.log || answer.index <= answer.start)) world.stale = id
      answer.read = true
    }
    // Kept for check(): thrown here, it would end up in the mode's own code.
    if (world.dropped && !tapped) world.cut = true
    return new Promise(resolve => { speaking = resolve })
  } }
  const inputs = sources.map(source => source === 'browser' ? browserInput() : serverInput())
  // Every round starts clean; anything that interrupts it taints its words.
  for (const [index, input] of inputs.entries()) {
    const listen = input.listen, mode = sources[index]
    input.listen = function (options) {
      world.tainted = world.heard = world.dropped = false
      // A round that ends for something to be read, although the person had begun.
      // The recording knows a voice by its rise from the quiet of the same round, after two samples.
      const speaks = () => mode === 'browser' ? world.heard : world.voice > world.quiet + 200 && Date.now() - world.voice > 150
      world.voice = 0; world.quiet = Infinity
      let over = false
      options.signal.addEventListener('abort', () => { world.dropped = !over && speaks(); queueMicrotask(() => { world.dropped = false }) })
      return listen.call(this, options).finally(() => { over = true })
    }
  }
  const conversation = createConversation({ sources, onSwitch: () => { world.switched = true }, allowed: () => world.allowed, inputs, output,
    send: async text => { sent.push({ text, byHand: tapped, tainted: world.tainted }); await Promise.resolve(); if (next() < 0.1) return false; delivered.add(text); last += 1; world.asked = last; return true },
    toDraft: text => drafts.push(text), channel: { claim() {}, onTaken(handler) { taken = handler }, close() {} } })
  const { state } = conversation
  sessionStorage.setItem('agenthub.conversationNotice.' + mode, 'accepted')
  const report = more => conversation.update({ covered: world.covered, attention: world.attention, ...more })
  const engine = act => () => { const target = world.engine; if (target?.onend) act(target) }
  const tap = act => async () => { tapped = true; try { await act() } finally { tapped = false } }
  const events = {
    hide: () => { world.visible = false; conversation.shown() }, show: () => { world.visible = true; conversation.shown() },
    'hide and show': () => { world.visible = false; conversation.shown(); world.visible = true; conversation.shown() },
    cover: () => { world.covered = true; report() }, uncover: () => { world.covered = false; report() },
    asks: () => { world.attention = { kind: pick(['approval', 'question']), key: 'k' + Math.floor(next() * 3) }; report({ turn: 'waiting' }) },
    answered: () => { world.attention = null; report({ turn: pick(['working', 'idle']) }) },
    works: () => report({ turn: 'working' }), idle: () => report({ turn: 'idle' }),
    answers: () => { last += 1; answer(); if (!world.gap) report({ turn: 'idle', last, asked: world.asked, answer: world.answer, log: world.log }) },
    // Without a connection nothing is loaded; what comes back is the same conversation or another one.
    'connection lost': () => { world.gap = true; report({ last: -1, asked: -1, answer: null, log: null }) },
    'connection back': () => { world.gap = false; report({ turn: 'idle', last, asked: world.asked, answer: world.answer, log: world.log }) },
    'other conversation': () => { world.log = 'log ' + (answers.size + 1); last = pick([0, 3, last + 2]); world.asked = -1; world.start = -1; answer({ old: true }); if (!world.gap) report({ turn: 'idle', last, asked: -1, answer: world.answer, log: world.log }) },
    'aloud or not': () => conversation.setAloud(!state.aloud),
    start: tap(() => { if (!state.on) { world.latched = false; world.tainted = false } if (!state.on) { world.start = last; for (const entry of answers.values()) entry.old = true } conversation.start({ covered: world.covered, attention: world.attention, ...(world.gap ? { last: -1, asked: -1, answer: null, log: null } : { last, asked: world.asked, answer: world.answer, log: world.log }) }) }),
    continue: tap(() => { if (state.phase === 'paused') { world.latched = false; conversation.resume() } }),
    'send now': tap(() => conversation.submit()), listen: tap(() => conversation.listen()), done: tap(() => conversation.finish()), hold: () => conversation.hold(),
    // A hand may hear again what was only shown, with "aloud" off. From then on none of them is a surprise.
    repeat: tap(() => { for (const entry of answers.values()) entry.read = true; conversation.repeat() }), 'read on': tap(() => { if (state.rest.length) conversation.readOn() }), language: tap(() => conversation.setLanguage(pick(['de', 'en']))),
    end: tap(() => conversation.stop()), 'stop agent': tap(() => { if (['working', 'attention'].includes(state.phase)) conversation.endTurn() }),
    'other tab': () => { if (next() < 0.2) taken() },
    'engine starts': engine(target => target.onstart()), 'speech ends': engine(target => target.onspeechend()),
    'words arrive': engine(target => { world.heard = true; target.onresult({ results: [[{ transcript: world.text() }]] }) }),
    'engine ends': engine(target => { world.live.delete(target); target.onend() }),
    'engine fails': engine(target => { world.live.delete(target); if (world.heard) world.tainted = true; target.onerror({ error: pick(['network', 'no-speech', 'audio-capture', 'aborted']) }); target.onend() }),
    'something late arrives': () => { if (world.pending.length) world.pending.splice(Math.floor(next() * world.pending.length), 1)[0]() },
    speaks: () => { if (world.level < 0.1) world.voice = Date.now(); world.level = 0.2 }, 'is quiet': () => { world.level = 0.001; world.voice = 0; world.quiet = Date.now() },
    unplugged: () => { for (const track of world.live) if (track.unplug) { world.tainted = true; track.unplug() } },
    'voice ends': () => { const end = speaking; speaking = null; end?.(pick(['done', 'done', 'failed', 'no-voice'])) },
    'moment passes': () => vi.advanceTimersByTimeAsync(300), 'seconds pass': () => vi.advanceTimersByTimeAsync(2500), 'long time passes': () => vi.advanceTimersByTimeAsync(50000)
  }
  // What brings a conversation forward. Followed most of the time: purely random orders hardly ever got as
  // far as sending, and then every rule holds.
  const forward = {
    off: ['start'], opening: ['something late arrives', 'engine starts'], listening: ['speaks', 'words arrive', 'seconds pass', 'is quiet', 'done', 'speech ends', 'engine ends'],
    transcribing: ['something late arrives', 'engine ends'], confirm: ['seconds pass', 'seconds pass', 'send now'], sending: ['moment passes'], working: ['answers', 'seconds pass'],
    speaking: ['voice ends', 'moment passes'], paused: ['show', 'uncover', 'continue'], attention: ['answered', 'show', 'uncover']
  }
  const names = Object.keys(events)
  const check = () => {
    // Once the hub has the microphone, the browser vendor hears nothing any more.
    if (world.switched && [...world.live].some(item => item.start)) throw new Error(`back to the browser: seed ${seed}: ${log.slice(-14).join(' > ')}`)
    const facts = { on: state.on, allowed: world.allowed, visible: world.visible, covered: world.covered, attention: world.attention, paused: world.latched || state.phase === 'paused' }
    const where = `seed ${seed} ${mode}: ${log.slice(-(process.env.SEED ? STEPS : 14)).join(' > ')} [${state.phase}]`
    if (world.live.size && !mayListen(facts)) throw new Error(`open microphone (${[...world.live].map(item => item.start ? "recognition" : "track")}): ${where}`)
    if (world.stale) throw new Error(`read "${world.stale}" from before or from elsewhere: ${where}`)
    if (world.cut) throw new Error(`cut the person off: ${where}`)
    if (world.live.size && speaking) throw new Error(`listens to itself: ${where}`)
    for (const { text, byHand, tainted } of sent) if (!byHand && tainted) throw new Error(`"${text}" went by itself: ${where}`)
    for (const text of drafts) if (delivered.has(text)) throw new Error(`"${text}" was sent and is in the field again: ${where}`)
    if (new Set(sent.map(entry => entry.text)).size !== sent.length) throw new Error(`sent twice: ${where}`)
    if (speaking && (!world.visible || world.covered || !state.on)) throw new Error(`speaks unseen: ${where}`)
  }
  for (let step = 0; step < STEPS; step++) {
    const name = pick(next() < 0.7 ? forward[state.phase] || names : names)
    log.push(name)
    // The longest recording is shorter than this; a permission or a transcription may take that long.
    const tooLong = name === 'long time passes' && state.phase === 'listening'
    const done = events[name]()
    if (state.on && state.phase !== 'notice' && (!world.visible || world.covered || name === 'hide and show')) world.latched = true
    if (world.attention || !world.visible || world.covered || world.latched || tooLong) world.tainted = true
    // Without letting a single promise go on: "at once" is part of the rule. Only a permission that comes
    // late is a live track before anybody can give it back.
    if (name !== 'something late arrives') check()
    await done
    await vi.advanceTimersByTimeAsync(0)
    if (!state.on) world.latched = false
    check()
  }
  conversation.dispose()
  world.pending.splice(0).forEach(act => act())
  await vi.advanceTimersByTimeAsync(60000)
  if (world.live.size) throw new Error(`open after the end: seed ${seed} ${mode}: ${log.join(' > ')} [${state.phase}]`)
  return { switched: Number(!!world.switched), sent: sent.length, alone: sent.filter(entry => !entry.byHand).length }
}

it.each([[['browser']], [['hub']], [['browser', 'hub']]])('%s: no order of events opens a microphone or sends words it may not', async sources => {
  const seeds = process.env.SEED ? [Number(process.env.SEED)] : Array.from({ length: RUNS }, (_, i) => i + 1)
  const total = { sent: 0, alone: 0, switched: 0 }
  for (const seed of seeds) {
    const result = await run(sources, seed)
    total.sent += result.sent; total.alone += result.alone; total.switched += result.switched
    vi.clearAllTimers()
  }
  // Otherwise the rules hold because nothing ever happens.
  if (!process.env.SEED) { expect(total.sent).toBeGreaterThan(RUNS / 4); expect(total.alone).toBeGreaterThan(RUNS / 50); if (sources.length > 1) expect(total.switched).toBeGreaterThan(RUNS / 20) }
  if (process.env.SHOW) console.log(sources, total)
}, 120000)

it('listens only when every fact allows it', () => {
  const good = { on: true, allowed: true, visible: true, covered: false, attention: null, paused: null }
  expect(mayListen(good)).toBe(true)
  for (const change of [{ on: false }, { allowed: false }, { visible: false }, { covered: true }, { attention: { key: 'k' } }, { paused: 'why' }])
    expect(mayListen({ ...good, ...change })).toBe(false)
})
