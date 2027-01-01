// @vitest-environment happy-dom
import { it, expect, vi } from 'vitest'
import { ref } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { startUploads } from './start-uploads.js'
import { keepStart, findStart, clearStarts } from './start-blobs.js'

it('retains the original files after failure and retries only missing slots of the same session', async () => {
  const files = ['first.txt', 'other.txt'].map(name => new File(['a'], name))
  const session = { id: 's', phase: 'Pending', waitingForFiles: { missing: 2 } }
  const slots = files.map(file => ({ spec: { name: file.name, size: 1 } }))
  const api = {
    createdSession: vi.fn(async () => session),
    startFiles: vi.fn(async () => ({ files: slots })),
    uploadStartFile: vi.fn(async (_, index) => {
      if (api.uploadStartFile.mock.calls.length === 2) throw new Error('offline')
      slots[index].id = 'ready'
    })
  }
  await keepStart('one', 'key', files)
  expect(await findStart('two', 's', api)).toBeUndefined()
  const sessions = ref([session])
  const { transfers, deliver } = startUploads(sessions, api, { startOwner: 'one' }, vi.fn())
  expect(api.startFiles).not.toHaveBeenCalled()
  sessions.value = [{ ...session, phase: 'Running' }]
  await flushPromises()
  const transfer = transfers.get('s')
  expect(transfer.error).toBeTruthy()
  await deliver(transfer)
  expect(api.uploadStartFile.mock.calls.map(([id, index]) => [id, index])).toEqual([['s', 0], ['s', 1], ['s', 1]])
  api.startFiles.mockResolvedValue({ released: 'launch' })
  sessions.value = [{ ...session, waitingForFiles: null }]
  await flushPromises()
  expect(await findStart('one', 's', api)).toBeUndefined()
})

it('clears local file copies on sign out', async () => {
  await keepStart('one', 'key', [new File(['a'], 'one.txt')])
  await clearStarts('one')
  const api = { createdSession: vi.fn() }
  expect(await findStart('one', 's', api)).toBeUndefined()
  expect(api.createdSession).not.toHaveBeenCalled()
})

it('a second selection under an unresolved key cannot overwrite the original bytes', async () => {
  const api = { createdSession: async () => ({ id: 's', waitingForFiles: {} }) }
  const first = new File(['abc'], 'one.txt')
  await keepStart('owner', 'lost', [first])
  const result = await keepStart('owner', 'lost', [new File(['xyz'], 'one.txt')])
  expect(result.existing).toBe(true)
  expect((await findStart('owner', 's', api)).files[0]).toBe(first)
  await clearStarts('owner')
})

it('expires local bytes after one day even if no confirmation arrived', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(10000)
  try {
    await keepStart('owner', 'expired', [new File(['a'], 'one.txt')])
    now.mockReturnValue(10000 + 24 * 60 * 60 * 1000)
    const api = { createdSession: async () => ({ id: 's', waitingForFiles: {} }) }
    expect(await findStart('owner', 's', api)).toBeUndefined()
  } finally { now.mockRestore(); await clearStarts('owner') }
})

it('shows a late missing file and skips it only on an explicit decision at its revision', async () => {
  const owner = { startOwner: 'owner' }
  const session = { id: 's', phase: 'Running', waitingForFiles: { confirming: true } }
  const sessions = ref([session])
  const files = [{ id: 'gone', spec: { name: 'one.txt', size: 1 } }]
  const api = {
    startFiles: vi.fn().mockResolvedValueOnce({ files, confirmed: true, revision: 'one' })
      .mockResolvedValue({ files, readFailed: true, failedId: 'gone', revision: 'two' }),
    decideStartFiles: vi.fn().mockResolvedValue({ files, confirmed: true, revision: 'three' })
  }
  const { transfers, deliver } = startUploads(sessions, api, owner, vi.fn())
  await flushPromises()
  sessions.value = [{ ...session, waitingForFiles: { missing: 1, readFailed: true } }]
  await flushPromises()
  const transfer = transfers.get('s')
  expect(transfer.state.failedId).toBe('gone')
  expect(api.decideStartFiles).not.toHaveBeenCalled()
  await deliver(transfer, 'without-missing')
  expect(api.decideStartFiles).toHaveBeenCalledWith('s', 'without-missing', 'two')
  expect(transfer.state.confirmed).toBe(true)
})

it('never starts a transfer on behalf of a collaborator or viewer', async () => {
  const sessions = ref(['Viewer', 'Collaborator'].map(accessRole => ({
    id: accessRole, phase: 'Running', accessRole, waitingForFiles: {}
  })))
  const api = { startFiles: vi.fn() }
  const { transfers } = startUploads(sessions, api, { startOwner: 'shared' }, vi.fn())
  expect(transfers.size).toBe(0)
  expect(api.startFiles).not.toHaveBeenCalled()
})

it.each(['absent', 'older replica'])('keeps unsaved bytes when the session is %s', async mode => {
  const session = { id: 's', phase: 'Running', waitingForFiles: { missing: 1 } }
  const owner = 'tab'
  const api = {
    createdSession: vi.fn().mockResolvedValue(session),
    startFiles: vi.fn().mockResolvedValue({ files: [{ spec: { name: 'one.txt', size: 1 } }] }),
    uploadStartFile: vi.fn().mockRejectedValue(new Error('offline'))
  }
  const close = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  const file = new File(['a'], 'one.txt')
  expect((await keepStart(owner, 'key', [file])).saved).toBe(false)
  expect(close()).toBe(false)
  const sessions = ref([session])
  const { transfers } = startUploads(sessions, api, { startOwner: owner }, vi.fn())
  await flushPromises()
  expect(transfers.get('s').key).toBe('key')
  api.startFiles.mockRejectedValue({ status: 404 })
  api.createdSession.mockResolvedValue({ id: 's' })
  sessions.value = mode === 'absent' ? [] : [{ id: 's' }]
  await flushPromises()
  expect(transfers.size).toBe(0)
  await findStart(owner, null, api)
  api.createdSession.mockResolvedValue(session)
  expect((await findStart(owner, 's', api)).files[0]).toBe(file)
  if (mode === 'absent') api.createdSession.mockRejectedValue({ status: 410 })
  else {
    api.createdSession.mockResolvedValue({ id: 's' })
    api.startFiles.mockResolvedValue({ started: true })
  }
  await findStart(owner, null, api)
  api.createdSession.mockResolvedValue(session)
  expect(await findStart(owner, 's', api)).toBeUndefined()
  expect(close()).toBe(true)
})

it('leaves a slot being uploaded from another browser alone', async () => {
  const session = { id: 's', phase: 'Running', waitingForFiles: { missing: 1 } }
  const api = {
    createdSession: async () => session,
    startFiles: async () => ({ files: [{ spec: { name: 'one.txt', size: 1 }, uploadUntil: new Date(Date.now() + 60000).toISOString() }] }),
    uploadStartFile: vi.fn()
  }
  await keepStart('another', 'key', [new File(['a'], 'one.txt')])
  const { transfers } = startUploads(ref([session]), api, { startOwner: 'another' }, vi.fn())
  await flushPromises()
  expect(api.uploadStartFile).not.toHaveBeenCalled()
  expect(transfers.get('s').error).toBe('')
  await clearStarts('another')
})
