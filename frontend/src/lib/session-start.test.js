// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ auth: { user: 'alice' } }))
vi.mock('../auth.js', () => ({ auth: mocks.auth }))
const status = (code, more) => Object.assign(new Error('HTTP ' + code), { status: code, ...more })
const sends = result => vi.fn(async (request, { sending }) => { sending(); if (result instanceof Error) throw result; return result })
const stored = () => JSON.parse(sessionStorage.getItem('agenthub.starts.' + encodeURIComponent(mocks.auth.user)) || '[]')
// As after a reload: what the module remembered is gone, the storage is not.
const load = async () => { vi.resetModules(); return import('./session-start.js') }
const openStart = async routine => {
  const lib = await load(), key = lib.takeKey()
  const api = { createSession: sends(new TypeError('x')), createdSession: vi.fn().mockRejectedValue(status(500)) }
  const failed = expect(lib.startSession(api, {}, { key, routine })).rejects.toMatchObject({ unanswered: true })
  await vi.advanceTimersByTimeAsync(20000)
  await failed
  return key
}
beforeEach(() => { vi.useFakeTimers(); sessionStorage.clear(); mocks.auth.user = 'alice' })
afterEach(() => vi.useRealTimers())

it('stores the key before the request leaves, and nothing for one that never leaves', async () => {
  const lib = await load(), key = lib.takeKey()
  let atSending
  await lib.startSession({ createSession: async (r, { sending }) => { sending(); atSending = stored(); return { id: 'n1' } } }, { prompt: 'secret' }, { key, routine: true })
  expect(atSending).toEqual([{ key, at: Date.now(), routine: true }])
  expect(stored()).toEqual([])
  const never = { createSession: async (r, { sending }) => { if (!sending()) throw new DOMException('x', 'AbortError') } }
  await expect(lib.startSession(never, {}, { key: lib.takeKey(), sending: () => false })).rejects.toMatchObject({ name: 'AbortError' })
  expect(stored()).toEqual([])
})

it.each([[400, true], [402, true], [403, true], [409, true], [410, true], [422, true], [401, false], [429, false]])('a %i to the start uses the key up: %s', async (code, settled) => {
  const lib = await load(), key = lib.takeKey(), ask = vi.fn()
  await expect(lib.startSession({ createSession: sends(status(code)), createdSession: ask }, {}, { key })).rejects.toMatchObject({ status: code })
  expect(stored().map(s => s.key)).toEqual(settled ? [] : [key])
  expect(ask).not.toHaveBeenCalled()
})

it.each([['a 408', status(408)], ['a 500', status(500)], ['an unconfirmed routine', status(503, { code: 'creation_unsettled' })], ['half an answer', new SyntaxError('x')], ['a page of a proxy', {}]])('asks after %s', async (_, answer) => {
  const lib = await load(), key = lib.takeKey()
  const ask = vi.fn().mockRejectedValueOnce(status(500)).mockRejectedValueOnce(new SyntaxError('x')).mockResolvedValueOnce(null).mockResolvedValue({ id: 'n1' })
  const start = lib.startSession({ createSession: sends(answer), createdSession: ask }, {}, { key })
  await vi.advanceTimersByTimeAsync(20000)
  expect(await start).toEqual({ id: 'n1' })
  expect(stored()).toEqual([])
})

it('after a reload says what became of the start', async () => {
  for (const [answer, told, left] of [
    [async () => ({ id: 'n1' }), { outcome: 'started', session: { id: 'n1' }, routine: true }, 0],
    [async () => { throw status(404) }, { outcome: 'unknown', routine: true }, 1],
    [async () => { throw status(410) }, { outcome: 'deleted', routine: true }, 0],
    [async () => { throw status(500) }, { outcome: 'unknown', routine: true }, 1]
  ]) {
    sessionStorage.clear()
    const key = await openStart(true), lib = await load(), tell = vi.fn(), createdSession = vi.fn(answer)
    const done = lib.recoverStarts({ createdSession }, tell)
    await vi.advanceTimersByTimeAsync(20000)
    await done
    expect(tell.mock.calls).toEqual([[told]])
    expect(createdSession).toHaveBeenCalledWith(key)
    expect(stored()).toHaveLength(left)
    // Not open any more, yet the next start uses it: the request may only have been slow.
    if (left) expect(lib.takeKey()).toBe(key)
    // Asked again for as long as nobody knows.
    const again = vi.fn(), next = (await load()).recoverStarts({ createdSession }, again)
    await vi.advanceTimersByTimeAsync(20000)
    await next
    expect(again).toHaveBeenCalledTimes(left)
  }
})

it('completes a routine the cluster had not confirmed, also after a reload', async () => {
  const unsettled = vi.fn().mockRejectedValue(status(503, { code: 'creation_unsettled' }))
  const complete = vi.fn().mockRejectedValueOnce(status(503, { code: 'creation_unsettled' })).mockResolvedValue({ id: 'r1' })
  const key = await openStart(true), lib = await load(), tell = vi.fn()
  const done = lib.recoverStarts({ createdSession: unsettled, completeCreatedSession: complete }, tell)
  await vi.advanceTimersByTimeAsync(20000)
  await done
  expect(tell.mock.calls).toEqual([[{ outcome: 'started', session: { id: 'r1' }, routine: true }]])
  expect(complete).toHaveBeenCalledTimes(2)
  expect(complete).toHaveBeenCalledWith(key)
  expect(stored()).toEqual([])
})

it('leaves a start to the form that takes its key', async () => {
  const key = await openStart(), lib = await load(), tell = vi.fn()
  const done = lib.recoverStarts({ createdSession: vi.fn().mockRejectedValue(status(404)) }, tell)
  await vi.advanceTimersByTimeAsync(1500)
  expect(lib.takeKey()).toBe(key)
  await vi.advanceTimersByTimeAsync(20000)
  await done
  expect(tell).not.toHaveBeenCalled()
  // Nor does a second form get it, until the first one is gone.
  expect(lib.takeKey()).not.toBe(key)
  lib.leaveKey(key)
  expect(lib.takeKey()).toBe(key)
})

it('is no business of the next person, and ends with the hub’s memory', async () => {
  const key = await openStart()
  mocks.auth.user = 'bob'
  const lib = await load(), createdSession = vi.fn()
  await lib.recoverStarts({ createdSession }, vi.fn())
  expect(createdSession).not.toHaveBeenCalled()
  expect(lib.takeKey()).not.toBe(key)
  mocks.auth.user = 'alice'
  vi.setSystemTime(Date.now() + lib.KEPT_MS)
  expect((await load()).takeKey()).not.toBe(key)
})

it('works without storage', async () => {
  const lib = await load(), broken = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
  expect(await lib.startSession({ createSession: sends({ id: 'n1' }) }, {}, { key: lib.takeKey() })).toEqual({ id: 'n1' })
  broken.mockRestore()
})
