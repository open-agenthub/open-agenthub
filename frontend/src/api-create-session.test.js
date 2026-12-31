// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'

let release
vi.mock('./auth.js', () => ({ auth: {}, config: {}, getToken: vi.fn(), getIdToken: () => null, login: vi.fn() }))
afterEach(() => vi.unstubAllGlobals())

it('asks after the login was renewed and right before the request leaves (#946)', async () => {
  const auth = await import('./auth.js')
  auth.getToken.mockImplementation(() => new Promise(resolve => { release = () => resolve('token') }))
  const fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: 'n1' }) }))
  vi.stubGlobal('fetch', fetch)
  const { api } = await import('./api.js')
  let wanted = true
  const sending = vi.fn(() => wanted)
  const cancelled = expect(api.createSession({ title: 'a' }, { sending, key: 'k1' })).rejects.toMatchObject({ name: 'AbortError' })
  await Promise.resolve()
  expect(sending).not.toHaveBeenCalled()
  wanted = false
  release()
  await cancelled
  expect(fetch).not.toHaveBeenCalled()
  wanted = true
  const created = api.createSession({ title: 'a' }, { sending, key: 'k1' })
  await Promise.resolve()
  release()
  expect(await created).toEqual({ id: 'n1' })
  expect(fetch).toHaveBeenCalledOnce()
  expect(fetch.mock.lastCall[1].headers).toMatchObject({ 'Idempotency-Key': 'k1', Authorization: 'Bearer token' })
})
