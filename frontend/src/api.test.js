// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { setHubTime, useClock } from './lib/clock.js'
import { deletesIn, deletesSoon } from './lib/expiry.js'

const authMocks = vi.hoisted(() => ({
  getToken: vi.fn().mockResolvedValue('access-token'),
  getIdToken: vi.fn().mockReturnValue(null),
  login: vi.fn(),
  auth: { enabled: true }
}))

vi.mock('./auth.js', () => ({
  auth: authMocks.auth,
  getToken: authMocks.getToken,
  getIdToken: authMocks.getIdToken,
  signInAgain: authMocks.login,
  initAuth: vi.fn(),
  config: {}
}))

import {
  api,
  getSessionFileContent,
  getSharedFileCapabilities,
  getSharedSessionFileContent,
  getSharedFilePresentation,
  listSharedSessionFiles,
  sharedSessionFileContentUrl
} from './api.js'

describe('session file API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      blob: vi.fn().mockResolvedValue(new Blob(['file'])),
      json: vi.fn().mockResolvedValue({ ok: true }),
      text: vi.fn().mockResolvedValue('')
    })
  })

  it('encodes session and file ids on authenticated metadata routes', async () => {
    await api.reserveSessionFile('session/one', { name: 'shot.png', mimeType: 'image/png', size: 8 })
    expect(fetch).toHaveBeenLastCalledWith('/api/sessions/session%2Fone/files/reserve', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer access-token' })
    }))

    await api.completeSessionFile('session/one', 'file/two')
    expect(fetch).toHaveBeenLastCalledWith('/api/sessions/session%2Fone/files/file%2Ftwo/complete', expect.any(Object))
  })

  it('sends the ID token only when the backend reads groups from it', async () => {
    await api.eeListGroups()
    expect(fetch.mock.lastCall[1].headers).not.toHaveProperty('X-AgentHub-Id-Token')

    authMocks.getIdToken.mockReturnValueOnce('id-token')
    await api.eeListGroups()
    expect(fetch.mock.lastCall[1].headers).toEqual(expect.objectContaining({
      Authorization: 'Bearer access-token',
      'X-AgentHub-Id-Token': 'id-token'
    }))
  })

  it('uploads a proxy file with auth and descriptor headers', async () => {
    const body = new Blob(['image'])
    await api.uploadSessionFile({
      kind: 'proxy',
      url: '/api/sessions/s1/files/f1/content',
      headers: { 'Content-Type': 'image/png' }
    }, body)

    expect(fetch).toHaveBeenCalledWith('/api/sessions/s1/files/f1/content', {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png', Authorization: 'Bearer access-token' },
      body
    })
  })

  it('does not leak the app bearer token to a presigned S3 upload', async () => {
    const body = new Blob(['image'])
    await api.uploadSessionFile({
      kind: 'presigned',
      url: 'https://storage.example/upload?signature=secret',
      headers: { 'Content-Type': 'image/png' }
    }, body)

    expect(fetch).toHaveBeenCalledWith('https://storage.example/upload?signature=secret', {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body
    })
  })

  it('builds content URLs without fetching or exposing presigned URLs', () => {
    expect(api.sessionFileContentUrl('session/one', 'file/two')).toBe(
      '/api/sessions/session%2Fone/files/file%2Ftwo/content')
    expect(sharedSessionFileContentUrl('token/value', 'file/two')).toBe(
      '/api/shared/token%2Fvalue/files/file%2Ftwo/content')
  })

  it('uses anonymous read-only shared routes', async () => {
    await getSharedFileCapabilities('token/value')
    expect(fetch).toHaveBeenLastCalledWith('/api/shared/token%2Fvalue/files/capabilities', expect.objectContaining({ method: 'GET' }))

    await listSharedSessionFiles('token/value')
    expect(fetch).toHaveBeenLastCalledWith('/api/shared/token%2Fvalue/files', expect.objectContaining({ method: 'GET' }))

    await getSharedFilePresentation('token/value')
    expect(fetch).toHaveBeenLastCalledWith('/api/shared/token%2Fvalue/files/presentation', expect.objectContaining({ method: 'GET' }))

    for (const [, init] of fetch.mock.calls) {
      expect(init.headers?.Authorization).toBeUndefined()
    }
  })

  it('fetches authenticated and shared file blobs without putting tokens in URLs', async () => {
    await getSessionFileContent('session/one', 'file/two')
    expect(fetch).toHaveBeenLastCalledWith('/api/sessions/session%2Fone/files/file%2Ftwo/content', {
      method: 'GET', headers: { Authorization: 'Bearer access-token' }
    })

    await getSharedSessionFileContent('token/value', 'file/two')
    expect(fetch).toHaveBeenLastCalledWith('/api/shared/token%2Fvalue/files/file%2Ftwo/content', {
      method: 'GET', headers: {}
    })
  })
})

describe('error mapping', () => {
  const failing = (status, body) => vi.fn().mockResolvedValue({
    ok: false, status, text: vi.fn().mockResolvedValue(body), json: vi.fn()
  })

  it('marks a 402 as license_required even when the body carries no code', async () => {
    // Most enterprise controllers answer with the message only; the gate keys on the code.
    globalThis.fetch = failing(402, '{"error":"An active enterprise license is required."}')
    const err = await api.listSessionShares('s1').catch(e => e)
    expect(err.status).toBe(402)
    expect(err.code).toBe('license_required')
    expect(err.message).toBe('An active enterprise license is required.')
  })

  it('keeps a code the body sends and ignores bodies that are not JSON', async () => {
    globalThis.fetch = failing(402, '{"error":"x","code":"seat_limit"}')
    expect((await api.listSessionShares('s1').catch(e => e)).code).toBe('seat_limit')

    globalThis.fetch = failing(402, 'Payment Required')
    expect((await api.listSessionShares('s1').catch(e => e)).code).toBe('license_required')
  })

  it('reads the code and message of a pending secret delete (#303)', async () => {
    globalThis.fetch = failing(503, '{"code":"secret_copies_pending","error":"1 session(s) may still hold the previous secret values","sessions":1}')
    const err = await api.deleteSecret('e1').catch(e => e)
    expect(err.status).toBe(503)
    expect(err.code).toBe('secret_copies_pending')
    expect(err.message).toBe('1 session(s) may still hold the previous secret values')
  })

  it('sets no code on other failures', async () => {
    globalThis.fetch = failing(404, '{"error":"not found","code":"session_not_found"}')
    const err = await api.listSessionShares('s1').catch(e => e)
    expect(err.status).toBe(404)
    expect(err.code).toBeUndefined()
  })

  it('applies the same mapping on the status-returning variant', async () => {
    globalThis.fetch = failing(402, '{"error":"license"}')
    const err = await api.setSignalPrefs({}).catch(e => e)
    expect(err.status).toBe(402)
    expect(err.code).toBe('license_required')
  })
})

describe('what a failure says', () => {
  const answer = (status, body) => { globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status, text: async () => body, json: vi.fn() }) }

  it('says the hub\'s own sentence, and keeps status and body for the callers', async () => {
    answer(400, '{"error":"The project no longer exists.","code":"gone"}')
    const err = await api.createSession({}).catch(e => e)
    expect(err.message).toBe('The project no longer exists.')
    expect([err.status, err.body.code, err.code]).toEqual([400, 'gone', undefined])
  })

  it('keeps everything a refused save sends', async () => {
    answer(409, '{"error":"Not saved.","code":"save_confirmation_required","version":"v1","saved":"2026-12-30T10:00:00Z","legacy":true,"reason":"No answer."}')
    const err = await api.pauseSession('s1').catch(e => e)
    expect(err).toMatchObject({ message: 'Not saved.', status: 409, code: 'save_confirmation_required', version: 'v1', saved: '2026-12-30T10:00:00Z', legacy: true, reason: 'No answer.' })
  })

  it('says that nobody answered, and leaves such an error without a status', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const err = await api.listProjects().catch(e => e)
    expect(err.message).toBe('The server cannot be reached. Check your connection and try again.')
    expect([err.name, err.status]).toEqual(['TypeError', undefined])
  })

  it('stops the lists that are given up', async () => {
    const fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }))
    vi.stubGlobal('fetch', fetch)
    const { signal } = new AbortController()
    for (const call of ['listSessions', 'listSessionOrder', 'listProjects', 'needsYou']) await api[call](signal)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/sessions', '/api/sessions/shared', '/api/session-organization/order', '/api/projects', '/api/needs-you'])
    expect(fetch.mock.calls.every(([, init]) => init.signal === signal)).toBe(true)
  })

  it('marks an ended sign-in with its status', async () => {
    answer(401, '')
    expect(await api.listProjects().catch(e => e)).toMatchObject({ status: 401, message: 'Your sign-in has expired. Sign in again.' })
  })

  it('treats a file and an upload the same way', async () => {
    answer(413, '<html><body>nginx</body></html>')
    expect((await getSessionFileContent('s1', 'f').catch(e => e)).message).toBe('This is too large for the server (HTTP 413).')
    answer(413, '{"code":"attachment_bytes_exceeded"}')
    expect((await api.uploadSessionFile({ kind: 'presigned', url: '/u' }, 'x').catch(e => e)).body.code).toBe('attachment_bytes_exceeded')
  })
})

describe('the hub’s time (#925)', () => {
  const deadline = { expiresAt: '2026-10-10T12:10:30Z', autoDeleteAfterSeconds: 7200, autoDeleteFrom: 'lastActivity' }
  let scope
  const hubSays = (date, url = '/api/sessions', age) => { globalThis.fetch = vi.fn(async asked => ({ ok: true, status: 200, json: async () => [], headers: new Headers(asked === url && date ? { Date: date, ...(age === undefined ? {} : { Age: age }) } : {}) })) }
  const shown = () => { const now = scope.run(useClock).value; return [deletesIn(deadline, now), deletesSoon(deadline, now)] }
  beforeEach(() => { scope = effectScope(); vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { scope.stop(); vi.useRealTimers(); vi.restoreAllMocks(); setHubTime(new Headers({ Date: new Date().toUTCString() })) })

  it.each([['20 minutes slow', -20], ['20 minutes fast', 20], ['right', 0], ['a day behind', -1440]])('counts by it when the computer’s clock is %s', async (_, minutes) => {
    vi.useFakeTimers({ now: Date.parse('2026-10-10T12:00:00Z') + minutes * 60_000, toFake: ['Date'] })
    hubSays('Sat, 10 Oct 2026 12:00:00 GMT')
    await api.listSessions()
    expect(shown()).toEqual(['Deletes in 10 min', true])
    expect(globalThis.fetch).toHaveBeenCalledTimes(2)
    // It goes on by itself, and a clock that is set right is noticed with the next list.
    vi.setSystemTime(Date.now() + 5 * 60_000)
    expect(shown()[0]).toBe('Deletes in 5 min')
    vi.setSystemTime(Date.parse('2026-10-10T12:06:00Z'))
    hubSays('Sat, 10 Oct 2026 12:06:00 GMT')
    await api.listSessions()
    expect(shown()[0]).toBe('Deletes in 4 min')
  })

  it('keeps what it knows when an answer has no time, or it is another answer', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-10-10T11:40:00Z'), toFake: ['Date'] })
    hubSays('Sat, 10 Oct 2026 12:00:00 GMT')
    await api.listSessions()
    hubSays('')
    await api.listSessions()
    hubSays('Sat, 10 Oct 2026 09:00:00 GMT', '/api/projects')
    await api.listProjects()
    expect(shown()[0]).toBe('Deletes in 10 min')
  })

  it.each([['1200', 'Deletes in 10 min'], ['0', 'Deletes in 30 min'], ['-1200', 'Deletes in 30 min'], ['soon', 'Deletes in 30 min'], ['99999999', 'Deletes in 30 min']])('adds an Age of %s to a kept answer', async (age, text) => {
    vi.useFakeTimers({ now: Date.parse('2026-10-10T12:00:00Z'), toFake: ['Date'] })
    hubSays('Sat, 10 Oct 2026 11:40:00 GMT', '/api/sessions', age)
    await api.listSessions()
    expect(shown()[0]).toBe(text)
    expect(globalThis.fetch.mock.calls.map(([, init]) => init.cache)).toEqual(['no-store', 'no-store'])
  })

  it('goes on when the computer’s clock is set back, and after sleep', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-10-10T12:00:00Z'), toFake: ['Date', 'performance'] })
    hubSays('Sat, 10 Oct 2026 12:00:00 GMT')
    await api.listSessions()
    vi.advanceTimersByTime(4 * 60_000)
    vi.setSystemTime(Date.parse('2026-10-10T11:44:00Z'))
    expect(shown()).toEqual(['Deletes in 6 min', true])
    // Asleep: only the computer's clock went on.
    hubSays('Sat, 10 Oct 2026 12:04:00 GMT')
    await api.listSessions()
    vi.setSystemTime(Date.now() + 5 * 60_000)
    expect(shown()[0]).toBe('Deletes in 1 min')
  })

  it('takes a second or two for the way of the answer, not for a wrong clock', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-10-10T12:00:02.900Z'), toFake: ['Date'] })
    hubSays('Sat, 10 Oct 2026 12:00:00 GMT')
    await api.listSessions()
    expect(scope.run(useClock).value).toBeCloseTo(Date.now(), -2)
  })
})

describe('shared session listing', () => {
  it('includes sanitized named grants and deduplicates owned sessions', async () => {
    globalThis.fetch = vi.fn(async url => ({ ok: true, status: 200, json: async () =>
      url === '/api/sessions' ? [{ id: 'owned' }] : [{ id: 'shared', accessRole: 'Viewer' }, { id: 'owned' }] }))
    expect(await api.listSessions()).toEqual([{ id: 'owned' }, { id: 'shared', accessRole: 'Viewer' }])
  })
  it('keeps owned sessions usable without an enterprise license', async () => {
    globalThis.fetch = vi.fn(async url => url === '/api/sessions'
      ? { ok: true, status: 200, json: async () => [{ id: 'owned' }] }
      : { ok: false, status: 402, text: async () => '{"error":"license required"}' })
    expect(await api.listSessions()).toEqual([{ id: 'owned' }])
  })
})
