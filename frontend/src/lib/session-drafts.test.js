import { beforeEach, expect, it, vi } from 'vitest'
import { draftAttachments, forgetGoneSessions, openDraftAttachments, workspaceDrafts, workspaceQueues } from './session-drafts.js'

beforeEach(() => { workspaceDrafts.clear(); workspaceQueues.clear(); draftAttachments.clear(); forgetGoneSessions([]) })

it('drops everything kept for a deleted session, its upload included, and nothing of the others', async () => {
  const api = { reserveSessionFile: vi.fn().mockResolvedValue({ file: { id: 'f' }, upload: {} }),
    uploadSessionFile: vi.fn(() => new Promise(() => {})), cancelSessionFileUpload: vi.fn().mockResolvedValue() }
  for (const id of ['gone', 'here']) {
    workspaceDrafts.set(id, 'text')
    workspaceQueues.set(id, [{ id: 1, text: 'queued' }])
    openDraftAttachments(id, api, () => {}).queue.add([new File(['x'], 'a.txt', { type: 'text/plain' })])
  }
  await vi.waitFor(() => expect(api.uploadSessionFile).toHaveBeenCalledTimes(2))
  forgetGoneSessions(['here'])
  expect(workspaceDrafts.has('gone')).toBe(true)
  forgetGoneSessions(['here'])
  for (const map of [workspaceDrafts, workspaceQueues, draftAttachments]) expect([...map.keys()]).toEqual(['here'])
  expect(api.uploadSessionFile.mock.calls[0][2].signal.aborted).toBe(true)
  expect(api.uploadSessionFile.mock.calls[1][2].signal.aborted).toBe(false)
  expect(api.cancelSessionFileUpload).toHaveBeenCalledWith('gone', 'f')
})

it('keeps a draft when one late list was asked for before the session existed', () => {
  workspaceDrafts.set('new', 'text')
  forgetGoneSessions([])
  forgetGoneSessions(['new'])
  forgetGoneSessions([])
  expect(workspaceDrafts.get('new')).toBe('text')
})
