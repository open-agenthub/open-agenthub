// @vitest-environment happy-dom
import { it, expect, vi } from 'vitest'
import { ref, nextTick } from 'vue'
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
  sessions.value = [{ ...session, waitingForFiles: null }]
  await nextTick()
  expect(await findStart('one', 's', api)).toBeUndefined()
})

it('clears local file copies on sign out', async () => {
  await keepStart('one', 'key', [new File(['a'], 'one.txt')])
  await clearStarts('one')
  const api = { createdSession: vi.fn() }
  expect(await findStart('one', 's', api)).toBeUndefined()
  expect(api.createdSession).not.toHaveBeenCalled()
})
