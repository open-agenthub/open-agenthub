// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SessionWorkspace from './SessionWorkspace.vue'

const mocks = vi.hoisted(() => ({
  deletions: vi.fn(), capabilities: vi.fn(), list: vi.fn(), presentation: vi.fn(), dismiss: vi.fn(),
  reserve: vi.fn(), upload: vi.fn(), complete: vi.fn(), remove: vi.fn(), content: vi.fn()
}))
vi.mock('../api.js', () => ({
  api: {
    sessionFileCapabilities: mocks.capabilities,
    fileDeletions: mocks.deletions,
    listSessionFiles: mocks.list,
    getFilePresentation: mocks.presentation,
    setFilePresentation: mocks.dismiss,
    reserveSessionFile: mocks.reserve,
    uploadSessionFile: mocks.upload,
    completeSessionFile: mocks.complete,
    deleteSessionFile: mocks.remove
  },
  getSharedFileCapabilities: mocks.capabilities,
  sharedFileDeletions: mocks.deletions,
  listSharedSessionFiles: mocks.list,
  getSharedFilePresentation: mocks.presentation,
  getSessionFileContent: mocks.content,
  getSharedSessionFileContent: mocks.content
}))

describe('files workspace', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    mocks.capabilities.mockResolvedValue({ limits: { presentationPollMilliseconds: 60_000 } })
    mocks.list.mockResolvedValue([{ id: 'f1', name: 'shot.png', mimeType: 'image/png', size: 12, state: 'Ready' }])
    mocks.presentation.mockResolvedValue({ revision: 7, fileId: 'f1' })
    mocks.dismiss.mockResolvedValue({ revision: 8, fileId: null })
    mocks.reserve.mockResolvedValue({ file: { id: 'f-new' }, upload: { kind: 'proxy', url: '/upload' } })
    mocks.upload.mockResolvedValue({})
    mocks.complete.mockResolvedValue({ id: 'f-new', name: 'cv.pdf', mimeType: 'application/pdf', size: 9 })
    mocks.remove.mockResolvedValue({})
  })

  it('shows deletion receipts as plain text and drops them on a session change', async () => {
    mocks.deletions.mockResolvedValueOnce([{ batch: 'b', at: '2027-01-02T09:30:00Z',
      ids: ['f1', 'f2'], names: ['<b>notes</b>.txt', 'draft.txt'] }])
    const wrapper = mount(SessionWorkspace, { props: { session: { id: 's1' } },
      global: { stubs: { BrowserPane: true, FilePreview: true } } })
    await flushPromises()
    await wrapper.vm.show('files')
    const line = wrapper.get('.deletion-lines')
    expect(line.text()).toContain('Agent deleted 2 files')
    expect(line.text()).toContain('<b>notes</b>.txt')
    expect(line.find('b').exists()).toBe(false)
    await wrapper.setProps({ session: { id: 's2' } })
    await flushPromises()
    expect(wrapper.find('.deletion-lines').exists()).toBe(false)
    wrapper.unmount()
  })

  it('lists the newest file first and opens that one', async () => {
    mocks.list.mockResolvedValue([{ id: 'f1', name: 'a.png', size: 1, state: 'Ready', savedAt: '2027-01-01T08:00:00Z' }, { id: 'f2', name: 'a.png', size: 1, state: 'Ready', savedAt: '2027-01-01T09:00:00Z' }])
    mocks.presentation.mockResolvedValue({ revision: 0, fileId: null })
    const wrapper = mount(SessionWorkspace, { props: { session: { id: 's1' } }, global: { stubs: { BrowserPane: true, FilePreview: true } } })
    await flushPromises()
    await wrapper.vm.show('files')
    await flushPromises()
    expect(wrapper.findAll('[data-file]').map(row => row.attributes('data-file'))).toEqual(['f2', 'f1'])
    expect(wrapper.get('[data-file="f2"]').classes()).toContain('active')
  })

  it('opens Files when a newer presentation revision selects a file', async () => {
    const wrapper = mount(SessionWorkspace, {
      props: { session: { id: 's1', browser: { phase: 'Stopped' } }, canWrite: true },
      slots: { default: '<div data-terminal>terminal</div>' },
      global: { stubs: { BrowserPane: true, FilePreview: true } }
    })
    await flushPromises()
    expect(wrapper.get('[data-session-split]').attributes('data-pane')).toBe('files')
    expect(wrapper.get('[data-file="f1"]').classes()).toContain('active')
  })

  it('keeps a local close across new presentations and restores an explicit open without one', async () => {
    const mountPane = () => mount(SessionWorkspace, {
      props: { session: { id: 's1' } },
      global: { stubs: { BrowserPane: true, FilePreview: true } }
    })
    const wrapper = mountPane()
    await flushPromises()
    await wrapper.vm.show('chat')
    await flushPromises()
    await wrapper.setProps({ session: { id: 's2' } })
    await flushPromises()
    expect(wrapper.find('[data-files-pane]').exists()).toBe(true)
    mocks.presentation.mockResolvedValue({ revision: 9, fileId: 'f1' })
    await wrapper.setProps({ session: { id: 's1' } })
    await flushPromises()
    expect(wrapper.find('[data-files-pane]').exists()).toBe(false)
    await wrapper.vm.openFiles()
    wrapper.unmount()
    mocks.presentation.mockResolvedValue({ revision: 10, fileId: null })
    const restored = mountPane()
    await flushPromises()
    expect(restored.find('[data-files-pane]').exists()).toBe(true)
    restored.unmount()
  })

  // The reported failure: a file uploaded through the pane disappeared from the listing after
  // the session was restarted. Closing the pane tears the workspace shell down, and the upload
  // queue used to delete everything it held — including files that were already the session's.
  it('does not delete an upload when closing the pane tears the workspace down', async () => {
    const wrapper = mount(SessionWorkspace, {
      props: { session: { id: 's1', browser: { phase: 'Stopped' } }, canWrite: true },
      slots: { default: '<div data-terminal>terminal</div>' },
      global: { stubs: { BrowserPane: true, FilePreview: true } }
    })
    await flushPromises()
    const pdf = new File(['cv'], 'cv.pdf', { type: 'application/pdf' })
    await wrapper.get('[data-files-pane]').trigger('drop', { dataTransfer: { files: [pdf] } })
    await flushPromises()
    expect(mocks.complete).toHaveBeenCalledWith('s1', 'f-new')

    await wrapper.vm.show('chat')
    await flushPromises()
    await flushPromises()
    expect(wrapper.find('[data-files-pane]').exists()).toBe(false)
    expect(mocks.remove).not.toHaveBeenCalled()
  })

  it('drops a deleted file from the list, keeps the pane open and re-reads the presentation', async () => {
    mocks.list.mockResolvedValue([
      { id: 'f1', name: 'shot.png', mimeType: 'image/png', size: 12, state: 'Ready' },
      { id: 'f2', name: 'notes.txt', mimeType: 'text/plain', size: 4, state: 'Ready' }
    ])
    const wrapper = mount(SessionWorkspace, {
      props: { session: { id: 's1', projectId: 'p1', browser: { phase: 'Stopped' } }, canWrite: true },
      slots: { default: '<div data-terminal>terminal</div>' },
      global: { stubs: { BrowserPane: true, FilePreview: true } }
    })
    await flushPromises()
    expect(wrapper.get('[data-file="f1"]').classes()).toContain('active')
    mocks.list.mockResolvedValue([{ id: 'f2', name: 'notes.txt', mimeType: 'text/plain', size: 4, state: 'Ready' }])
    mocks.presentation.mockResolvedValue({ revision: 8, fileId: null })
    const presentationReads = mocks.presentation.mock.calls.length

    await wrapper.get('[data-file-delete="f1"]').trigger('click')
    expect(wrapper.get('[data-file-delete-presented]').exists()).toBe(true)
    expect(wrapper.get('[data-file-delete-project]').exists()).toBe(true)
    await wrapper.get('[data-file-delete-confirm-button]').trigger('click')
    await flushPromises()

    expect(mocks.remove).toHaveBeenCalledWith('s1', 'f1')
    expect(wrapper.find('[data-file="f1"]').exists()).toBe(false)
    expect(wrapper.find('[data-file="f2"]').exists()).toBe(true)
    expect(wrapper.find('[data-files-pane]').exists()).toBe(true)
    expect(mocks.presentation.mock.calls.length).toBeGreaterThan(presentationReads)
  })

  it('dismisses a shared presentation without conflating local close', async () => {
    const wrapper = mount(SessionWorkspace, {
      props: { session: { id: 's1', browser: { phase: 'Stopped' } }, canWrite: true },
      slots: { default: '<div data-terminal>terminal</div>' },
      global: { stubs: { BrowserPane: true, FilePreview: true } }
    })
    await flushPromises()
    await wrapper.get('[data-files-dismiss]').trigger('click')
    expect(mocks.dismiss).toHaveBeenCalledWith('s1', null)
  })

  it('closes to the chat with a running browser, which stays one click away', async () => {
    const wrapper = mount(SessionWorkspace, {
      props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true },
      slots: { default: '<div data-terminal>terminal</div>' },
      global: { stubs: { BrowserPane: true, FilePreview: true } }
    })
    await flushPromises()
    await wrapper.vm.show('chat')
    await flushPromises()
    expect(wrapper.find('[data-files-pane]').exists()).toBe(false)
    expect(wrapper.get('[data-session-split]').attributes('data-pane')).toBe('chat')
    wrapper.vm.show('browser')
    await flushPromises()
    expect(wrapper.get('[data-session-split]').attributes('data-pane')).toBe('browser')
    expect(mocks.dismiss).not.toHaveBeenCalled()
  })

  it('closes Files on Escape from the file list', async () => {
    const wrapper = mount(SessionWorkspace, {
      props: { session: { id: 's1', browser: { phase: 'Stopped' } }, canWrite: true },
      slots: { default: '<div data-terminal>terminal</div>' },
      global: { stubs: { BrowserPane: true, FilePreview: true } }
    })
    await flushPromises()
    await wrapper.get('[data-file="f1"]').trigger('keydown', { key: 'Escape' })
    expect(wrapper.find('[data-files-pane]').exists()).toBe(false)
    expect(mocks.dismiss).not.toHaveBeenCalled()
  })

  describe('live refresh', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      mocks.capabilities.mockResolvedValue({ limits: { presentationPollMilliseconds: 1000 } })
      mocks.content.mockResolvedValue(new Blob(['%PDF'], { type: 'application/pdf' }))
      URL.createObjectURL = vi.fn(() => 'blob:preview')
      URL.revokeObjectURL = vi.fn()
    })
    afterEach(() => vi.useRealTimers())

    // The reported failure: the preview reloaded every few seconds although the file had not
    // changed. A failed list read emptied the pane, which dropped the selected file, and the
    // next successful read brought it back as a fresh selection — refetched and reframed.
    it('keeps the preview when a refresh of the file list fails', async () => {
      const file = { id: 'f1', name: 'report.pdf', mimeType: 'application/pdf', size: 4, state: 'Ready', previewState: 'None' }
      mocks.list.mockImplementation(async () => [{ ...file }])
      const wrapper = mount(SessionWorkspace, {
        props: { session: { id: 's1', browser: { phase: 'Stopped' } }, canWrite: true },
        slots: { default: '<div data-terminal>terminal</div>' },
        global: { stubs: { BrowserPane: true } }
      })
      await flushPromises()
      const frame = wrapper.get('[data-file-preview="pdf"]').element
      expect(mocks.content).toHaveBeenCalledTimes(1)

      mocks.list.mockRejectedValueOnce(Object.assign(new Error('502 Bad Gateway'), { status: 502 }))
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(wrapper.find('[data-file="f1"]').exists()).toBe(true)
      expect(wrapper.find('[data-file-preview="pdf"]').element).toBe(frame)

      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(mocks.list.mock.calls.length).toBeGreaterThanOrEqual(3)
      expect(mocks.content).toHaveBeenCalledTimes(1)
      expect(wrapper.get('[data-file-preview="pdf"]').element).toBe(frame)
      wrapper.unmount()
    })

    it('still picks up a new file on the next successful refresh', async () => {
      mocks.list.mockResolvedValue([{ id: 'f1', name: 'a.pdf', mimeType: 'application/pdf', size: 4, state: 'Ready' }])
      const wrapper = mount(SessionWorkspace, {
        props: { session: { id: 's1', browser: { phase: 'Stopped' } }, canWrite: true },
        slots: { default: '<div data-terminal>terminal</div>' },
        global: { stubs: { BrowserPane: true, FilePreview: true } }
      })
      await flushPromises()
      mocks.list.mockResolvedValue([
        { id: 'f1', name: 'a.pdf', mimeType: 'application/pdf', size: 4, state: 'Ready' },
        { id: 'f2', name: 'b.png', mimeType: 'image/png', size: 9, state: 'Ready' }
      ])
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(wrapper.find('[data-file="f2"]').exists()).toBe(true)
      wrapper.unmount()
    })
  })
})

it('retires receipts from the conversation after a day but keeps them in Files', async () => {
  const { provideFileDeletions } = await import('../lib/file-deletions.js')
  const { default: Lines } = await import('./FileDeletionLines.vue')
  vi.useFakeTimers()
  const wrapper = mount({
    components: { Lines },
    setup() { return provideFileDeletions({ session: { id: 's1' } }) },
    template: '<div><Lines recent-only /><Lines /></div>'
  })
  try {
    mocks.deletions.mockResolvedValueOnce([{ batch: 'a', at: new Date().toISOString(), ids: ['f'], names: ['draft'] }])
    await wrapper.vm.refresh()
    await wrapper.vm.$nextTick()
    expect(wrapper.findAll('.deletion-lines')).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(86400000)
    expect(wrapper.findAll('.deletion-lines')).toHaveLength(1)
    expect(wrapper.text()).toContain('draft')
  } finally { wrapper.unmount(); vi.useRealTimers() }
})
