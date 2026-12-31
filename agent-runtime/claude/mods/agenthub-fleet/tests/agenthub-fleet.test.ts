// Runs under `claude plugin test` (no session, login or network): the session agent's loopback
// endpoints are stubbed through the http.fetch event, the clock is the kit's.
import { expect, mock, test } from 'claude-code/testing'

const INBOX_URL = 'http://127.0.0.1:7681/agenthub/mod/inbox'
const HEARTBEAT_URL = 'http://127.0.0.1:7681/agenthub/mod/heartbeat'
const LIMIT_URL = 'http://127.0.0.1:7681/agenthub/mod/limit'
const ACK_URL = 'http://127.0.0.1:7681/agenthub/mod/ack'

type Reply = { hubPending?: boolean; messages?: unknown[]; status?: number; down?: boolean }

/** Stubs everything the mod touches and records what it asked Claude Code to do. */
function world(on, replies: Reply[], env: Record<string, string> = { AGENTHUB_MOD_TOKEN: 'mod-secret' }) {
  const clock = mock.clock(on)
  mock.env(on, env)
  const calls = {
    fetches: [] as { url: string; method: string; auth: string }[],
    limits: [] as { kind: string; percentUsed: number; resetsAt: string | null }[],
    submits: [] as string[],
    contexts: [] as (readonly string[] | undefined)[],
    aborts: [] as string[],
    statuses: [] as (string | undefined)[],
    logs: [] as string[],
    usage: { context: { window: 200000, tokens: 1000, percent: 1 }, rateLimits: [] as unknown[] },
    limitStatus: 202,
    refuseSubmit: undefined as 'drop' | 'fail' | undefined,
    appends: [] as string[],
    refuseAppend: false,
    refuseStep: false,
    acks: [] as { id: string; outcome: string }[][],
    // Whether the session agent still waits for the acknowledged ids (it answered the hub late).
    ackWaiting: true
  }
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', () => ({ value: undefined }))
  on('session.usage', () => ({ value: calls.usage }))
  // The engine answers session.measure with the units that moved; here the test is the engine.
  on('session.measure', ($, e) => ({ changed: e.changed }))
  on('http.fetch', ($, e) => {
    const init = e.init ?? {}
    calls.fetches.push({ url: e.url, method: init.method ?? 'GET', auth: String(init.headers?.Authorization ?? '') })
    if (e.url === HEARTBEAT_URL) return { value: { status: 204, ok: true, headers: {}, text: '' } }
    if (e.url === ACK_URL) {
      const results = JSON.parse(String(init.body)).results
      calls.acks.push(results)
      const accepted = calls.ackWaiting ? results.map(entry => entry.id) : []
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ accepted }) } }
    }
    if (e.url === LIMIT_URL) {
      calls.limits.push(JSON.parse(String(init.body)))
      return { value: { status: calls.limitStatus, ok: calls.limitStatus < 300, headers: {}, text: '' } }
    }
    const reply = replies.shift() ?? { messages: [] }
    if (reply.down) return { deny: 'connection refused' }
    const status = reply.status ?? 200
    return { value: { status, ok: status < 300, headers: {}, text: JSON.stringify({ messages: reply.messages ?? [], hubPending: reply.hubPending }) } }
  })
  on('prompt.submit', ($, e, next) => {
    // A refusal is { drop }, as a blocking settings hook beneath answers; prompt.submit has no
    // { deny }, and Claude Code 2.1.292+ fails a test whose own hook returns one (#340).
    if (calls.refuseSubmit === 'drop') return { drop: 'blocked by a UserPromptSubmit hook' }
    // Beneath this hook the kit has no engine, so passing the prompt on rejects: the engine
    // failing outright rather than refusing.
    if (calls.refuseSubmit === 'fail') return next(e)
    calls.submits.push(e.text)
    calls.contexts.push(e.context)
    return { text: e.text }
  })
  on('turn.abort', ($, e) => {
    calls.aborts.push(e.turnId)
    return { value: undefined }
  })
  on('ui.status', ($, e) => {
    calls.statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.log', ($, e) => {
    calls.logs.push(e.text)
    return { value: undefined }
  })
  // The kit keeps the row beneath this hook; an answer without next would be refused.
  on('session.append', ($, e, next) => {
    if (calls.refuseAppend) return { deny: 'refused by policy' }
    const text = e.message.content.map(block => block.text).join('')
    calls.appends.push(text)
    return next(e)
  })
  // The engine's model request, answered at once with a text-only response.
  on('turn.step', async function* ($, e) {
    // What the real engine returns when the API refuses the request: it does not throw.
    if (calls.refuseStep) return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  return { clock, calls }
}

const priority = { id: 'm-1', from: 'rev-1', fromTitle: 'Code Reviewer', body: 'Please fix MR 42', priority: true, interrupt: false }
const interrupt = { ...priority, id: 'm-2', body: 'Stop, the branch is wrong', interrupt: true }
const plain = { id: 'm-3', from: 'rev-1', fromTitle: 'Code Reviewer', body: 'when you have a minute', priority: false, interrupt: false }

test('a priority message becomes the next prompt, headed with its sender', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [priority] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await clock.advance(3000)

  expect(calls.submits).toEqual(['[AgentHub message from agent "Code Reviewer" (rev-1)]\nPlease fix MR 42'])
  expect(calls.aborts).toEqual([])
  // The heartbeat went out at start, the inbox poll with the mod's own token.
  expect(calls.fetches[0]).toEqual({ url: HEARTBEAT_URL, method: 'POST', auth: 'Bearer mod-secret' })
  expect(calls.fetches[1]).toEqual({ url: INBOX_URL, method: 'GET', auth: 'Bearer mod-secret' })
})

test('an interrupt aborts the running turn before the prompt is submitted', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [interrupt] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await clock.advance(3000)

  expect(calls.aborts).toEqual(['turn-7'])
  expect(calls.submits).toEqual(['[AgentHub message from agent "Code Reviewer" (rev-1)]\nStop, the branch is wrong'])
})

test('an interrupt after the turn completed submits without aborting anything', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [interrupt] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await $.turn.complete({ turnId: 'turn-7', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await clock.advance(3000)

  expect(calls.aborts).toEqual([])
  expect(calls.submits.length).toBe(1)
})

const plainText = '[AgentHub message from agent "Code Reviewer" (rev-1)]\nwhen you have a minute'

// #98: the message was held for a prompt the person might never type, after the session agent
// had told the hub it was delivered. An idle agent has to get it without anyone typing.
test('a plain message arriving while no turn runs becomes a prompt of its own', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [plain] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await clock.advance(3000)

  expect(calls.submits).toEqual([plainText])
  expect(calls.aborts).toEqual([])
  expect(calls.statuses).toEqual([undefined])

  const answer = await $.command.run({ command: 'inbox', args: '', origin: { kind: 'composer' } })
  expect(answer.text).toBe('No fleet messages are waiting.')
})

test('a plain message during a turn waits on the status line and goes once the turn is over', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [plain] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await clock.advance(3000)
  expect(calls.submits).toEqual([])
  expect(calls.statuses).toEqual(['📨 1 fleet message — /inbox'])

  await $.turn.complete({ turnId: 'turn-7', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await clock.advance(3000)
  expect(calls.submits).toEqual([plainText])
  expect(calls.statuses[1]).toBeUndefined()

  // Released once: later idle polls find nothing to submit.
  await clock.advance(6000)
  expect(calls.submits.length).toBe(1)
})

test('during a turn /inbox hands the waiting messages over instead', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [plain] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await clock.advance(3000)

  const answer = await $.command.run({ command: 'inbox', args: '', origin: { kind: 'composer' } })
  expect(answer.text).toBe(plainText)
  expect(calls.statuses[1]).toBeUndefined()

  await $.turn.complete({ turnId: 'turn-7', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await clock.advance(3000)
  expect(calls.submits).toEqual([])
})

test('waiting messages ride along as context with the next prompt, once', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [plain] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await clock.advance(3000)
  await $.prompt.submit({ text: 'carry on' })
  await $.prompt.submit({ text: 'and again' })

  expect(calls.submits).toEqual(['carry on', 'and again'])
  expect(calls.contexts[0]).toEqual([plainText])
  expect(calls.contexts[1]).toBeUndefined()

  // Already handed over with the prompt: the end of the turn releases nothing more.
  await $.turn.complete({ turnId: 'turn-7', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await clock.advance(3000)
  expect(calls.submits.length).toBe(2)
})

for (const refusal of ['drop', 'fail'] as const) {
  test(`a release the engine refuses (${refusal}) keeps the message and tries again on the next idle poll`, async ($, on) => {
    const { clock, calls } = world(on, [{ messages: [plain] }])
    calls.refuseSubmit = refusal

    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await clock.advance(3000)
    expect(calls.submits).toEqual([])
    expect(calls.logs.some(line => /fleet prompt failed/.test(line))).toBe(true)
    expect(calls.statuses.at(-1)).toBe('📨 1 fleet message — /inbox')

    calls.refuseSubmit = undefined
    await clock.advance(3000)
    expect(calls.submits).toEqual([plainText])
    expect(calls.statuses.at(-1)).toBeUndefined()
  })
}

test('a dropped priority message is not lost: it waits and goes on the next idle poll', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [priority] }])
  calls.refuseSubmit = 'drop'

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await clock.advance(3000)
  expect(calls.submits).toEqual([])
  expect(calls.logs.some(line => /fleet prompt failed: dropped: blocked/.test(line))).toBe(true)
  expect(calls.statuses.at(-1)).toBe('📨 1 fleet message — /inbox')

  calls.refuseSubmit = undefined
  await clock.advance(3000)
  expect(calls.submits.length).toBe(1)
  expect(calls.submits[0]).toContain('Please fix MR 42')
})

test('a failed poll is a debug line and the timer keeps going', async ($, on) => {
  const { clock, calls } = world(on, [{ down: true }, { status: 500 }, { messages: [priority] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await clock.advance(3000)
  await clock.advance(3000)
  expect(calls.submits).toEqual([])
  expect(calls.logs.length).toBe(2)
  expect(calls.logs[0]).toMatch(/fleet poll failed/)
  expect(calls.logs[1]).toMatch(/HTTP 500/)

  await clock.advance(3000)
  expect(calls.submits.length).toBe(1)
})

// ---- usage limits (docs/account-limits.md) ---------------------------------------------------

const measure = (rateLimits: unknown[]) =>
  ({ context: { window: 200000, tokens: 1000, percent: 1 }, rateLimits, changed: ['rateLimits'] })
const fiveHourFull = { kind: 'five_hour', percentUsed: 100, resetsAt: '2026-10-11T15:00:00.000Z' }
const weekHalf = { kind: 'seven_day', percentUsed: 48.5, resetsAt: '2026-10-14T00:00:00.000Z' }

test('a window at 100 % is reported to the session agent once per reset, with the mod token', async ($, on) => {
  const { calls } = world(on, [])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.session.measure(measure([fiveHourFull, weekHalf]))
  // The same reading again, as every turn raises it: nothing new to say.
  await $.session.measure(measure([fiveHourFull, weekHalf]))

  expect(calls.limits).toEqual([{ kind: 'five_hour', percentUsed: 100, resetsAt: '2026-10-11T15:00:00.000Z' }])
  const post = calls.fetches.find(f => f.url === LIMIT_URL)
  expect(post).toEqual({ url: LIMIT_URL, method: 'POST', auth: 'Bearer mod-secret' })

  // The window reset and filled up again: a new reset time is a new report.
  await $.session.measure(measure([{ ...fiveHourFull, resetsAt: '2026-10-11T20:00:00.000Z' }]))
  expect(calls.limits.length).toBe(2)
  expect(calls.limits[1].resetsAt).toBe('2026-10-11T20:00:00.000Z')
})

test('under the threshold nothing is reported, and the threshold comes from the environment', async ($, on) => {
  const { calls } = world(on, [], { AGENTHUB_MOD_TOKEN: 'mod-secret', AGENTHUB_LIMIT_THRESHOLD: '90' })

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 89.9 }, weekHalf]))
  expect(calls.limits).toEqual([])

  await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 90 }]))
  expect(calls.limits).toEqual([{ kind: 'five_hour', percentUsed: 90, resetsAt: null }])
})

test('a turn that ended on an API error reads the usage afresh and reports a full window', async ($, on) => {
  const { calls } = world(on, [])
  calls.usage = { context: { window: 200000, tokens: 1000, percent: 1 }, rateLimits: [fiveHourFull] }

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'go', turnId: 'turn-1' })
  await $.turn.complete({ turnId: 'turn-1', answer: '', durationMs: 10, isAborted: false, reason: 'error' })

  expect(calls.limits).toEqual([{ kind: 'five_hour', percentUsed: 100, resetsAt: '2026-10-11T15:00:00.000Z' }])
  // A later measurement with the same window does not repeat it.
  await $.session.measure(measure([fiveHourFull]))
  expect(calls.limits.length).toBe(1)
})

test('a refused report is retried on the next measurement, a failed one is a debug line', async ($, on) => {
  const { calls } = world(on, [])
  calls.limitStatus = 503

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.session.measure(measure([fiveHourFull]))
  expect(calls.limits.length).toBe(1)
  expect(calls.logs.some(line => /HTTP 503/.test(line))).toBe(true)

  calls.limitStatus = 202
  await $.session.measure(measure([fiveHourFull]))
  expect(calls.limits.length).toBe(2)
  await $.session.measure(measure([fiveHourFull]))
  expect(calls.limits.length).toBe(2)
})

test('without a mod token the mod stays inert', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, {})
  const fetches: string[] = []
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', () => ({ value: undefined }))
  on('session.measure', ($, e) => ({ changed: e.changed }))
  on('http.fetch', ($, e) => {
    fetches.push(e.url)
    return { value: { status: 200, ok: true, headers: {}, text: '{"messages":[]}' } }
  })

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await clock.advance(9000)
  await $.session.measure({ context: { window: 200000, percent: 1 }, rateLimits: [{ kind: 'five_hour', percentUsed: 100 }], changed: ['rateLimits'] })

  expect(fetches).toEqual([])
})

/** One model request of a turn, read to its end as the engine reads it. */
async function step($, turnId: string, agentId?: string) {
  const stream = $.turn.step({ turnId, index: 0, model: 'm', messageCount: 1, ...(agentId ? { agentId } : {}) })
  for await (const chunk of stream) void chunk
  return stream.result
}

const priorityText = '[AgentHub message from agent "Code Reviewer" (rev-1)]\nPlease fix MR 42'
const interruptText = '[AgentHub message from agent "Code Reviewer" (rev-1)]\nStop, the branch is wrong'
const unreadText = 'The AgentHub message from agent "Code Reviewer" (rev-1) above arrived while your last answer was being written.'

// #390: a plugin's prompt runs only once the session is idle, and a busy session's turn can be
// its whole task. The message has to reach the running turn instead.
test('a priority message during a turn is appended to it, not queued behind it', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [priority] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await clock.advance(3000)

  expect(calls.appends).toEqual([priorityText])
  expect(calls.submits).toEqual([])
  expect(calls.aborts).toEqual([])
  expect(calls.acks).toEqual([[{ id: 'm-1', outcome: 'appended' }]])

  // A later request of the turn read it: the turn's end submits nothing.
  await step($, 'turn-7')
  await $.turn.complete({ turnId: 'turn-7', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await clock.advance(3000)
  expect(calls.submits).toEqual([])
})

// The answer that was streaming is stored after the appended row, so only a request that started
// after the append shows that the model read it.
test('a message appended while the last answer streamed is submitted when the turn ends', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [priority] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await clock.advance(3000)
  await $.turn.complete({ turnId: 'turn-7', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(calls.submits).toEqual([])
  await clock.advance(3000)

  // The row is in the conversation already; the prompt only points at it, and only once.
  expect(calls.submits).toEqual([unreadText])
  await clock.advance(6000)
  expect(calls.submits).toEqual([unreadText])
})

// #997: the notice was queued behind the prompt that ended the turn, and came when that one was done.
test('a message that the next turn reads is not announced', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [priority] }, { messages: [interrupt] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await clock.advance(6000)
  await $.turn.complete({ turnId: 'turn-7', answer: '', durationMs: 10, isAborted: true, reason: 'aborted' })
  await $.turn.start({ text: interruptText, turnId: 'turn-8' })
  await step($, 'turn-8')
  await clock.advance(9000)
  await $.turn.complete({ turnId: 'turn-8', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await clock.advance(6000)

  expect(calls.appends).toEqual([priorityText])
  expect(calls.submits).toEqual([interruptText])
})

test('a message is still announced when the API refused the request that carried it', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [priority] }])
  calls.refuseStep = true

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await clock.advance(3000)
  await step($, 'turn-7')
  await $.turn.complete({ turnId: 'turn-7', answer: '', durationMs: 10, isAborted: false, reason: 'error' })
  await clock.advance(3000)
  expect(calls.submits).toEqual([unreadText])

  // Announced once: a turn that fails as well does not start the next.
  await $.turn.start({ text: unreadText, turnId: 'turn-8' })
  await step($, 'turn-8')
  await $.turn.complete({ turnId: 'turn-8', answer: '', durationMs: 10, isAborted: false, reason: 'error' })
  await clock.advance(6000)
  expect(calls.submits).toEqual([unreadText])
})

test('a run that ends with its turn announces an unread message at once', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [priority] }])

  await $.session.start({ surface: 'headless', isInteractive: false, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await clock.advance(3000)
  await $.turn.complete({ turnId: 'turn-7', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })

  expect(calls.submits).toEqual([unreadText])
})

test('an append that is refused is reported, and left to the inbox while the session agent waits', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [priority] }, { messages: [{ ...priority, id: 'm-9' }] }])
  calls.refuseAppend = true

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await clock.advance(3000)
  expect(calls.acks).toEqual([[{ id: 'm-1', outcome: 'failed' }]])
  expect(calls.submits).toEqual([])

  // Too late for the session agent's answer: the mod keeps it as a prompt for the turn's end.
  calls.ackWaiting = false
  await clock.advance(3000)
  expect(calls.acks[1]).toEqual([{ id: 'm-9', outcome: 'failed' }])
  expect(calls.submits).toEqual([priorityText])
})

test('a subagent\'s turn does not end the main turn', async ($, on) => {
  const { clock, calls } = world(on, [{ messages: [priority] }])

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'refactor everything', turnId: 'turn-7' })
  await $.turn.start({ text: 'look around', turnId: 'turn-8', agentId: 'agent-1' })
  await $.turn.complete({ turnId: 'turn-8', agentId: 'agent-1', answer: 'found it', durationMs: 10, isAborted: false, reason: 'answer' })
  await clock.advance(3000)

  expect(calls.appends).toEqual([priorityText])
  expect(calls.submits).toEqual([])

  // A subagent's request does not read the main conversation; only the main loop's does.
  await step($, 'turn-9', 'agent-2')
  await $.turn.complete({ turnId: 'turn-7', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await clock.advance(3000)
  expect(calls.submits).toEqual([unreadText])
})

const hubEnv = { AGENTHUB_MOD_TOKEN: 'mod-secret', AGENTHUB_MOD_NEXT_TURN: '1' }
const takeUrl = 'http://127.0.0.1:7681/agenthub/mod/take'

test('a busy mod leaves plain bodies at the hub until /inbox takes them once', async ($, on) => {
  const { clock, calls } = world(on, [{ hubPending: true }, { messages: [plain] }, {}], hubEnv)
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'review', turnId: 'running' })
  await clock.advance(3000)
  expect(calls.fetches.some(call => call.url === takeUrl)).toBe(false)
  const command = { command: 'inbox', args: '', origin: { kind: 'composer' as const } }
  expect((await $.command.run(command)).text).toBe(plainText)
  expect((await $.command.run(command)).text).toBe('No fleet messages are waiting.')
  expect(calls.submits).toEqual([])
})

test('the first idle poll takes plain messages in order', async ($, on) => {
  const { clock, calls } = world(on, [{ hubPending: true }, { messages: [plain, { ...plain, id: 'later', body: 'second' }] }], hubEnv)
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await clock.advance(3000)
  expect(calls.submits.length).toBe(1)
  expect(calls.submits[0].startsWith(plainText)).toBe(true)
  expect(calls.submits[0].endsWith('second')).toBe(true)
})

test('a person can collect the next turn with a submitted prompt', async ($, on) => {
  const { calls } = world(on, [{ messages: [plain] }, {}], hubEnv)
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.prompt.submit({ text: 'carry on' })
  await $.prompt.submit({ text: 'again' })
  expect(calls.contexts.filter(context => context?.includes(plainText)).length).toBe(1)
})

test('turn completion checks for shared and refused priority rows without a notification', async ($, on) => {
  const { clock, calls } = world(on, [{}, { messages: [plain, priority] }], hubEnv)
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.turn.start({ text: 'review', turnId: 'running' })
  await $.turn.complete({ turnId: 'running', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await clock.advance(3000)
  expect(calls.submits).toEqual([plainText + '\n\n' + priorityText])
  expect(calls.aborts).toEqual([])
})

test('after a hub outage only the idle poll retries until the hub recovers', async ($, on) => {
  const { clock, calls } = world(on, [{ status: 503 }, {}, { messages: [plain] }], hubEnv)
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await $.prompt.submit({ text: 'first' })
  await $.prompt.submit({ text: 'second' })
  expect(calls.fetches.filter(call => call.url === takeUrl).length).toBe(1)
  await clock.advance(3000)
  expect(calls.submits).toEqual(['first', 'second', plainText])
})
