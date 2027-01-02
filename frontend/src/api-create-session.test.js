// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'

let release
vi.mock('./auth.js', () => ({ auth: {}, config: {}, getToken: vi.fn(), getIdToken: () => null, signInAgain: vi.fn() }))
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

it('uses the dedicated start route only for nonempty manifests and keeps the original key', async () => {
  const { getToken } = await import('./auth.js')
  getToken.mockResolvedValue('token')
  const fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: 'created' }) }))
  vi.stubGlobal('fetch', fetch)
  const { api } = await import('./api.js')
  const session = { title: 'Read this' }
  const files = [{ name: 'notes.txt', mimeType: 'text/plain', size: 5 }]
  await api.createSession(session, { key: 'key', files: [] })
  await api.createSession(session, { key: 'another', files })
  const [[ordinary, first], [attached, second]] = fetch.mock.calls
  expect(ordinary).toBe('/api/sessions')
  expect(JSON.parse(first.body)).toEqual(session)
  expect(attached).toBe('/api/sessions/with-files')
  expect(JSON.parse(second.body)).toEqual({ session, files })
  expect(new Headers(second.headers).get('Idempotency-Key')).toBe('another')
})
