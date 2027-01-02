// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import FilesPane from './FilesPane.vue'

const mocks = vi.hoisted(() => ({
  api: {
    reserveSessionFile: vi.fn(),
    uploadSessionFile: vi.fn(),
    completeSessionFile: vi.fn(),
    deleteSessionFile: vi.fn().mockResolvedValue({})
  },
  content: vi.fn(),
  sharedContent: vi.fn()
}))

vi.mock('../api.js', () => ({
  api: mocks.api,
  getSessionFileContent: mocks.content,
  getSharedSessionFileContent: mocks.sharedContent
}))

describe('FilesPane', () => {
  it('says when each file was saved, exactly for a screen reader and above the open file', () => {
    const files = [{ id: 'b', name: 'report.pdf', size: 12, state: 'Ready', savedAt: '2026-12-31T10:20:30Z' },
      { id: 'a', name: 'report.pdf', size: 12, state: 'Ready', savedAt: '2026-12-31T10:20:05Z' }, { id: 'old', name: 'from an older hub', size: 1, state: 'Ready' }]
    const wrapper = mount(FilesPane, { props: { sessionId: 's1', files, selectedId: 'b' }, global: { stubs: { FilePreview: true } } })
    const exact = iso => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' })
    const time = wrapper.get('[data-file="b"] time')
    expect(time.attributes('datetime')).toBe(files[0].savedAt)
    expect(time.attributes('title')).toBe(`Saved ${exact(files[0].savedAt)}`)
    // Read once, and not together with the two visible forms.
    expect(time.findAll('span').filter(part => !part.attributes('aria-hidden')).map(part => part.text())).toEqual([`Saved ${exact(files[0].savedAt)}`])
    expect(wrapper.get('[data-file="a"] time').text()).not.toBe(time.text())
    expect(wrapper.get('[data-files-saved]').text()).toBe(`Saved ${exact(files[0].savedAt)}`)
    expect(wrapper.find('[data-file="old"] time').exists()).toBe(false)
  })

  it('leads to the skills of the session in one line, but not from a share link', async () => {
    mocks.api.browseSkills = vi.fn().mockResolvedValue({ items: [], session: { id: 's1', title: 't', usable: 12, saved: 1 } })
    const openSkills = vi.fn()
    const pane = props => mount(FilesPane, { props: { sessionId: 's1', files: [], ...props }, global: { provide: { openSkills }, stubs: { FilePreview: true } } })
    const wrapper = pane()
    await flushPromises()
    expect(wrapper.get('[data-session-skills]').text()).toContain('12 skills, 1 saved here')
    await wrapper.get('[data-session-skills]').trigger('click')
    expect(openSkills).toHaveBeenCalledWith('s1')

    mocks.api.browseSkills.mockClear()
    const shared = pane({ sharedToken: 'token' })
    await flushPromises()
    expect(mocks.api.browseSkills).not.toHaveBeenCalled()
    expect(shared.find('[data-session-skills]').exists()).toBe(false)

    mocks.api.browseSkills.mockRejectedValue(new Error('older hub'))
    const old = pane()
    await flushPromises()
    expect(old.find('[data-session-skills]').exists()).toBe(false)
  })

  it('selects files and offers the shared dismiss', async () => {
    const wrapper = mount(FilesPane, { props: {
      sessionId: 's1',
      files: [{ id: 'f1', name: 'shot.png', mimeType: 'image/png', size: 12, state: 'Ready' }],
      selectedId: 'f1', capabilities: {}, canWrite: true, presented: true,
      onSelect: vi.fn(), onDismiss: vi.fn()
    }, global: { stubs: { FilePreview: true } } })
    await wrapper.get('[data-file="f1"]').trigger('click')
    await wrapper.get('[data-files-dismiss]').trigger('click')
    expect(wrapper.emitted('select')[0]).toEqual(['f1'])
    expect(wrapper.emitted('dismiss')).toHaveLength(1)
  })

  it('in a narrow pane shows the list first, a tapped file alone, and the list again (#826)', async () => {
    const files = [{ id: 'f1', name: 'a.png', size: 1, state: 'Ready' }, { id: 'f2', name: 'b.png', size: 1, state: 'Ready' }]
    const wrapper = mount(FilesPane, { props: { sessionId: 's1', files, selectedId: 'f1', capabilities: {} }, global: { stubs: { FilePreview: true } } })
    // Opening Files selects a file for the wide layout; here that must not hide the list.
    expect(wrapper.classes()).not.toContain('reading')
    await wrapper.get('[data-file="f1"]').trigger('click')
    expect(wrapper.classes()).toContain('reading')
    await wrapper.get('[data-files-back]').trigger('click')
    expect(wrapper.classes()).not.toContain('reading')
    await wrapper.setProps({ selectedId: 'f2', presented: true })
    expect(wrapper.classes()).toContain('reading')
    // Deleted or dismissed: nothing is left to read.
    await wrapper.setProps({ selectedId: null, presented: false })
    expect(wrapper.classes()).not.toContain('reading')
    wrapper.unmount()
  })

  describe('search (#826)', () => {
    const files = ['2026-March-Report.pdf', 'report-april.pdf', 'shot.png'].map((name, i) => ({ id: `f${i}`, name, mimeType: 'application/pdf', size: 1, state: 'Ready' }))
    const pane = (props = {}) => mount(FilesPane, { attachTo: document.body, props: { sessionId: 's1', files, selectedId: 'f2', capabilities: {}, canWrite: true, ...props }, global: { stubs: { FilePreview: true } } })
    const names = wrapper => wrapper.findAll('[data-file]').map(row => row.attributes('data-file'))
    const count = wrapper => wrapper.get('[data-files-count]').text()

    it('finds files by every word in any order and says how many', async () => {
      const wrapper = pane()
      expect(count(wrapper)).toBe('3 files')
      await wrapper.get('[data-files-search]').setValue(' REPORT march')
      expect([names(wrapper), count(wrapper)]).toEqual([['f0'], '1 of 3'])
      // The open file stays open: searching is not selecting.
      expect(wrapper.get('.toolbar-title').text()).toBe('shot.png')
      await wrapper.get('[data-files-search]').setValue('nothing')
      expect(wrapper.get('[data-files-none]').text()).toContain('nothing')
      await wrapper.get('[data-files-search-clear]').trigger('click')
      expect(names(wrapper)).toHaveLength(3)
      expect(document.activeElement).toBe(wrapper.get('[data-files-search]').element)
      wrapper.unmount()
    })
    it('keeps the search when the agent presents a file it does not match, and Back lands on it', async () => {
      const wrapper = pane()
      await wrapper.get('[data-files-search]').setValue('report')
      expect(wrapper.get('[data-files-outside]').text()).toBe('Outside search results')
      await wrapper.setProps({ presented: true })
      await wrapper.get('[data-files-back]').trigger('click')
      await flushPromises()
      expect(names(wrapper)).toEqual(['f0', 'f1'])
      expect(document.activeElement).toBe(wrapper.get('[data-files-search]').element)
      await wrapper.setProps({ selectedId: 'f0' })
      expect(wrapper.find('[data-files-outside]').exists()).toBe(false)
      wrapper.unmount()
    })
    it('takes Escape only while there is something to clear', async () => {
      const wrapper = pane(), outside = vi.fn()
      document.body.addEventListener('keydown', outside)
      await wrapper.get('[data-files-search]').setValue('shot')
      await wrapper.get('[data-files-search]').trigger('keydown', { key: 'Escape' })
      expect([names(wrapper).length, outside.mock.calls.length]).toEqual([3, 0])
      await wrapper.get('[data-files-search]').trigger('keydown', { key: 'Escape' })
      expect(outside).toHaveBeenCalledTimes(1)
      document.body.removeEventListener('keydown', outside)
      wrapper.unmount()
    })
    it('ends the search for an upload and for another session, and needs a file to search', async () => {
      mocks.api.reserveSessionFile.mockReturnValue(new Promise(() => {}))
      const wrapper = pane()
      await wrapper.get('[data-files-search]').setValue('shot')
      await wrapper.get('[data-files-pane]').trigger('drop', { dataTransfer: { files: [new File(['x'], 'new.txt')] } })
      expect(names(wrapper)).toHaveLength(3)
      await wrapper.get('[data-files-search]').setValue('shot')
      await wrapper.setProps({ sessionId: 's2' })
      expect(names(wrapper)).toHaveLength(3)
      await wrapper.setProps({ files: [] })
      expect(wrapper.find('[data-files-search]').exists()).toBe(false)
      wrapper.unmount()
    })
  })

  it('uploads dropped files and asks the workspace to refresh once they land', async () => {
    mocks.api.reserveSessionFile.mockResolvedValue({
      file: { id: 'f-new' }, upload: { kind: 'proxy', url: '/upload' }
    })
    mocks.api.uploadSessionFile.mockResolvedValue({})
    mocks.api.completeSessionFile.mockResolvedValue({
      id: 'f-new', name: 'notes.txt', mimeType: 'text/plain', size: 4
    })

    const wrapper = mount(FilesPane, {
      props: { sessionId: 's1', files: [], capabilities: {}, canWrite: true },
      global: { stubs: { FilePreview: true } }
    })
    const file = new File(['note'], 'notes.txt', { type: 'text/plain' })
    await wrapper.get('[data-files-pane]').trigger('drop', { dataTransfer: { files: [file] } })
    await flushPromises()

    expect(mocks.api.reserveSessionFile).toHaveBeenCalledWith('s1', expect.objectContaining({ name: 'notes.txt' }))
    expect(mocks.api.completeSessionFile).toHaveBeenCalledWith('s1', 'f-new')
    expect(wrapper.emitted('uploaded')?.length).toBeGreaterThan(0)
  })

  it('keeps a finished upload when the pane goes away', async () => {
    mocks.api.reserveSessionFile.mockResolvedValue({
      file: { id: 'f-new' }, upload: { kind: 'proxy', url: '/upload' }
    })
    mocks.api.uploadSessionFile.mockResolvedValue({})
    mocks.api.completeSessionFile.mockResolvedValue({
      id: 'f-new', name: 'notes.txt', mimeType: 'text/plain', size: 4
    })

    mocks.api.deleteSessionFile.mockClear()

    const wrapper = mount(FilesPane, {
      props: { sessionId: 's1', files: [], capabilities: {}, canWrite: true },
      global: { stubs: { FilePreview: true } }
    })
    const file = new File(['note'], 'notes.txt', { type: 'text/plain' })
    await wrapper.get('[data-files-pane]').trigger('drop', { dataTransfer: { files: [file] } })
    await flushPromises()

    // Once the listing carries the file the upload row hands over to it, so the pane shows the
    // file once and the queue no longer holds something it does not own.
    await wrapper.setProps({ files: [{ id: 'f-new', name: 'notes.txt', mimeType: 'text/plain', size: 4 }] })
    await flushPromises()
    expect(wrapper.find('[data-files-uploads]').exists()).toBe(false)

    wrapper.unmount()
    await flushPromises()
    expect(mocks.api.deleteSessionFile).not.toHaveBeenCalled()
  })

  it('offers no upload affordance in a shared read-only view', () => {
    const wrapper = mount(FilesPane, {
      props: { sessionId: 's1', files: [], capabilities: {}, canWrite: false, sharedToken: 'tok' },
      global: { stubs: { FilePreview: true } }
    })
    expect(wrapper.find('[data-files-upload]').exists()).toBe(false)
    expect(wrapper.find('[data-files-input]').exists()).toBe(false)
  })

  describe('download', () => {
    const office = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    const files = [
      { id: 'img', name: 'shot.png', mimeType: 'image/png', size: 12, state: 'Ready' },
      { id: 'pdf', name: 'cv.pdf', mimeType: 'application/pdf', size: 12, state: 'Ready' },
      { id: 'md', name: 'notes.md', mimeType: 'text/markdown', size: 12, state: 'Ready' },
      { id: 'txt', name: 'big.log', mimeType: 'text/plain', size: 3 * 1024 * 1024, state: 'Ready' },
      { id: 'deck', name: 'deck.pptx', mimeType: office, size: 12, state: 'Ready', previewState: 'Ready', previewFileId: 'deck-pdf' },
      { id: 'html', name: 'page.html', mimeType: 'text/html', size: 12, state: 'Ready' },
      { id: 'gone', name: 'old.png', mimeType: 'image/png', size: 12, state: 'Expired' }
    ]
    let saved

    beforeEach(() => {
      vi.clearAllMocks()
      saved = []
      URL.createObjectURL = vi.fn(blob => { saved.push({ blob }); return `blob:save-${saved.length}` })
      URL.revokeObjectURL = vi.fn()
      // happy-dom would try to navigate; record what the browser would have been asked to save.
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
        saved.at(-1).name = this.download
      })
    })
    afterEach(() => { vi.restoreAllMocks() })

    const mountPane = (props = {}) => mount(FilesPane, {
      props: { sessionId: 's1', files, capabilities: {}, ...props },
      global: { stubs: { FilePreview: true } }
    })

    it('offers a download for every listed file whatever its preview kind', () => {
      const wrapper = mountPane()
      for (const id of ['img', 'pdf', 'md', 'txt', 'deck', 'html']) {
        expect(wrapper.find(`[data-file-download="${id}"]`).exists()).toBe(true)
      }
      // Its content is gone; the backend answers 410 for it.
      expect(wrapper.find('[data-file-download="gone"]').exists()).toBe(false)
    })

    it('saves a text file whole and under its own name, not the 1 MiB the preview shows', async () => {
      const original = new Blob([new Uint8Array(3 * 1024 * 1024).fill(65)], { type: 'text/plain' })
      mocks.content.mockResolvedValue(original)
      const wrapper = mountPane()
      await wrapper.get('[data-file-download="txt"]').trigger('click')
      await flushPromises()

      expect(mocks.content).toHaveBeenCalledWith('s1', 'txt')
      expect(saved).toHaveLength(1)
      expect(saved[0].name).toBe('big.log')
      expect(saved[0].blob.size).toBe(original.size)
      expect(wrapper.emitted('select')).toBeUndefined()
    })

    it('fetches the Office document itself, not the PDF rendered for its preview', async () => {
      mocks.content.mockResolvedValue(new Blob(['PK\u0003\u0004deck'], { type: office }))
      const wrapper = mountPane({ selectedId: 'deck' })
      await wrapper.get('[data-files-download]').trigger('click')
      await flushPromises()

      expect(mocks.content).toHaveBeenCalledTimes(1)
      expect(mocks.content).toHaveBeenCalledWith('s1', 'deck')
      expect(saved[0].name).toBe('deck.pptx')
      expect(await saved[0].blob.text()).toBe('PK\u0003\u0004deck')
    })

    // A blob: URL is same-origin and served with the blob's type. If the saved link were ever
    // navigated to instead of downloaded, a text/html label would run the upload on our origin.
    it('never hands the browser a download_only type under its own label', async () => {
      mocks.content.mockResolvedValue(new Blob(['<script>alert(1)<\/script>'], { type: 'text/html' }))
      const wrapper = mountPane()
      await wrapper.get('[data-file-download="html"]').trigger('click')
      await flushPromises()

      expect(saved[0].blob.type).toBe('application/octet-stream')
      expect(await saved[0].blob.text()).toBe('<script>alert(1)<\/script>')
      expect(saved[0].name).toBe('page.html')
    })

    it('downloads through the share token for a viewer of a shared session', async () => {
      mocks.sharedContent.mockResolvedValue(new Blob(['png'], { type: 'image/png' }))
      const wrapper = mountPane({ sharedToken: 'tok', canWrite: false, selectedId: 'img' })
      await wrapper.get('[data-files-download]').trigger('click')
      await flushPromises()

      expect(mocks.sharedContent).toHaveBeenCalledWith('tok', 'img')
      expect(mocks.content).not.toHaveBeenCalled()
      expect(saved[0].name).toBe('shot.png')
    })

    it('says so when the content cannot be fetched and lets the user try again', async () => {
      mocks.content.mockRejectedValueOnce(new Error('403 file_access_denied'))
      const wrapper = mountPane({ selectedId: 'pdf' })
      await wrapper.get('[data-files-download]').trigger('click')
      await flushPromises()

      expect(saved).toHaveLength(0)
      expect(wrapper.get('[data-files-download-error]').text()).toContain('cv.pdf')
      expect(wrapper.get('[data-files-download]').attributes('disabled')).toBeUndefined()

      mocks.content.mockResolvedValue(new Blob(['%PDF'], { type: 'application/pdf' }))
      await wrapper.get('[data-files-download]').trigger('click')
      await flushPromises()
      expect(saved).toHaveLength(1)
      expect(wrapper.find('[data-files-download-error]').exists()).toBe(false)
    })

    // In a narrow pane the preview is hidden while the list shows, and its bar held the only alert.
    it('says so outside the list and the preview, until it is closed or another session opens', async () => {
      mocks.content.mockRejectedValue(new Error('403'))
      const wrapper = mountPane({ selectedId: 'pdf' })
      await wrapper.get('[data-file-download="img"]').trigger('click')
      await flushPromises()
      const alert = wrapper.get('[data-files-download-error]')
      expect(alert.text()).toContain('shot.png could not be downloaded.')
      expect(alert.element.closest('.file-main, .file-rail')).toBeNull()
      await wrapper.get('[data-files-download-error-close]').trigger('click')
      expect(wrapper.find('[data-files-download-error]').exists()).toBe(false)
      await wrapper.get('[data-file-download="img"]').trigger('click')
      await flushPromises()
      await wrapper.setProps({ sessionId: 's2' })
      expect(wrapper.find('[data-files-download-error]').exists()).toBe(false)
    })

    it('does not start the same download twice while it is running', async () => {
      let finish
      mocks.content.mockReturnValue(new Promise(resolve => { finish = resolve }))
      const wrapper = mountPane()
      await wrapper.get('[data-file-download="img"]').trigger('click')
      await wrapper.get('[data-file-download="img"]').trigger('click')
      expect(mocks.content).toHaveBeenCalledTimes(1)
      finish(new Blob(['png']))
      await flushPromises()
      expect(saved).toHaveLength(1)
    })
  })

  describe('deleting a file', () => {
    const doc = { id: 'doc', name: 'report.docx', mimeType: 'application/msword', size: 10, state: 'Ready', previewFileId: 'pdf' }
    const preview = { id: 'pdf', name: 'report.preview.pdf', mimeType: 'application/pdf', size: 5, state: 'Ready' }
    const shot = { id: 'img', name: 'shot.png', mimeType: 'image/png', size: 12, state: 'Ready' }
    const mountDelete = (props = {}) => mount(FilesPane, {
      props: { sessionId: 's1', files: [doc, preview, shot], capabilities: {}, canWrite: true, ...props },
      global: { stubs: { FilePreview: true } }
    })
    let confirmSpy

    beforeEach(() => {
      mocks.api.deleteSessionFile.mockReset().mockResolvedValue(null)
      confirmSpy = vi.fn(() => true)
      globalThis.confirm = confirmSpy
    })

    it('is offered to writers, never on a share link, and not on a preview that belongs to a document', () => {
      const writer = mountDelete()
      expect(writer.find('[data-file-delete="img"]').exists()).toBe(true)
      expect(writer.find('[data-file-delete="doc"]').exists()).toBe(true)
      expect(writer.find('[data-file-delete="pdf"]').exists()).toBe(false)

      expect(mountDelete({ canWrite: false }).find('[data-file-delete]').exists()).toBe(false)
      expect(mountDelete({ sharedToken: 'tok' }).find('[data-file-delete]').exists()).toBe(false)
    })

    it('asks inside the row and deletes only on the second click', async () => {
      const wrapper = mountDelete({ presentedId: 'doc', inProject: true })
      await wrapper.get('[data-file-delete="doc"]').trigger('click')

      const confirmation = wrapper.get('[data-file-delete-confirm]')
      expect(confirmation.text()).toContain('Delete report.docx?')
      expect(confirmation.find('[data-file-delete-presented]').exists()).toBe(true)
      expect(confirmation.find('[data-file-delete-preview]').exists()).toBe(true)
      expect(confirmation.find('[data-file-delete-project]').exists()).toBe(true)
      expect(mocks.api.deleteSessionFile).not.toHaveBeenCalled()

      await wrapper.get('[data-file-delete-confirm-button]').trigger('click')
      await flushPromises()

      expect(confirmSpy).not.toHaveBeenCalled()
      expect(mocks.api.deleteSessionFile).toHaveBeenCalledWith('s1', 'doc')
      expect(wrapper.emitted('deleted')).toEqual([['doc']])
      expect(wrapper.find('[data-file-delete-confirm]').exists()).toBe(false)
    })

    it('mentions neither presentation nor project when they do not apply', async () => {
      const wrapper = mountDelete({ presentedId: 'doc' })
      await wrapper.get('[data-file-delete="img"]').trigger('click')
      const confirmation = wrapper.get('[data-file-delete-confirm]')
      expect(confirmation.find('[data-file-delete-presented]').exists()).toBe(false)
      expect(confirmation.find('[data-file-delete-preview]').exists()).toBe(false)
      expect(confirmation.find('[data-file-delete-project]').exists()).toBe(false)
    })

    it('keeps the file when the user says Keep or presses Escape', async () => {
      const wrapper = mountDelete()
      await wrapper.get('[data-file-delete="img"]').trigger('click')
      await wrapper.get('[data-file-delete-keep]').trigger('click')
      expect(wrapper.find('[data-file-delete-confirm]').exists()).toBe(false)

      await wrapper.get('[data-file-delete="img"]').trigger('click')
      await wrapper.get('[data-file-delete-confirm]').trigger('keydown', { key: 'Escape' })
      expect(wrapper.find('[data-file-delete-confirm]').exists()).toBe(false)
      expect(mocks.api.deleteSessionFile).not.toHaveBeenCalled()
      expect(wrapper.emitted('deleted')).toBeUndefined()
    })

    it('says why a delete was refused and keeps the question open', async () => {
      mocks.api.deleteSessionFile.mockRejectedValueOnce(Object.assign(new Error('409'), { status: 409, code: 'file_upload_pending' }))
      const wrapper = mountDelete()
      await wrapper.get('[data-file-delete="img"]').trigger('click')
      await wrapper.get('[data-file-delete-confirm-button]').trigger('click')
      await flushPromises()

      expect(wrapper.get('[data-file-delete-error]').text()).toBe('shot.png is still uploading.')
      expect(wrapper.emitted('deleted')).toBeUndefined()

      mocks.api.deleteSessionFile.mockRejectedValueOnce(Object.assign(new Error('403'), { status: 403 }))
      await wrapper.get('[data-file-delete-confirm-button]').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-file-delete-error]').text()).toBe('You cannot delete files in this session.')
    })

    it('treats a file someone else already deleted as deleted', async () => {
      mocks.api.deleteSessionFile.mockRejectedValueOnce(Object.assign(new Error('404'), { status: 404 }))
      const wrapper = mountDelete()
      await wrapper.get('[data-file-delete="img"]').trigger('click')
      await wrapper.get('[data-file-delete-confirm-button]').trigger('click')
      await flushPromises()
      expect(wrapper.emitted('deleted')).toEqual([['img']])
    })
  })
})

describe('Selecting files for deletion', () => {
  function pane(props = {}) {
    const files = ['a', 'b', 'c'].map(id => ({ id, name: id + '.txt', state: 'Ready', size: 12 }))
    files[0].previewFileId = 'c'
    return mount(FilesPane, { props: { sessionId: 's1', files, canWrite: true, ...props },
      global: { stubs: { FilePreview: true } } })
  }

  it('shows the configured limit from 80 percent without adding write rights', async () => {
    const w = pane({ canWrite: false, usage: { count: 7, limit: 10 } })
    expect(w.get('[data-files-count]').text()).toBe('3 files')
    await w.setProps({ usage: { count: 8, limit: 10 } })
    expect(w.get('[data-files-count]').text()).toBe('8 of 10 files')
    expect(w.find('[data-select-files]').exists()).toBe(false)
    await w.setProps({ canWrite: true, sharedToken: 'link' })
    expect(w.find('[data-select-files]').exists()).toBe(false)
    w.unmount()
  })

  it('toggles only deletable search matches and preserves hidden selections', async () => {
    const w = pane()
    await w.get('[data-select-files]').trigger('click')
    const toggle = w.get('[data-select-shown]')
    await toggle.trigger('click')
    expect(w.get('[data-delete-selected]').text()).toContain('(2)')
    expect(w.get('[data-file=c]').attributes('aria-pressed')).toBe('false')
    await w.get('[data-files-search]').setValue('b.')
    expect(toggle.text()).toBe('Clear shown')
    await toggle.trigger('click')
    expect(w.get('[data-delete-selected]').text()).toContain('(1)')
    await w.get('[data-files-search]').setValue('c.')
    expect(toggle.element.disabled).toBe(true)
    await w.get('[data-delete-selected]').trigger('click')
    expect(w.get('.batch-review').text()).toContain('a.txt')
    expect(w.get('.batch-review').text()).not.toContain('b.txt')
    w.unmount()
  })

  async function review(w) {
    await w.get('[data-select-files]').trigger('click')
    expect(w.get('[data-file=c]').element.disabled).toBe(true)
    for (const id of ['a', 'b']) await w.get('[data-file=' + id + ']').trigger('click')
    await w.get('[data-files-search]').setValue('b')
    await w.get('[data-delete-selected]').trigger('click')
    expect(w.get('.batch-review').text()).toContain('a.txt')
  }

  it('requires confirmation even for filtered files and keeps only failed files selected', async () => {
    const remove = mocks.api.deleteSessionFile.mockReset().mockRejectedValueOnce({ status: 404 }).mockRejectedValueOnce({ status: 503 })
    const w = pane()
    await review(w)
    expect(remove).not.toHaveBeenCalled()
    await w.get('[data-confirm-selected]').trigger('click')
    await flushPromises()
    expect(w.emitted('deleted')).toEqual([[['a']]])
    expect(w.get('[data-delete-selected]').text()).toContain('(1)')
    expect(w.get('[data-file=b]').attributes('aria-pressed')).toBe('true')
    w.unmount()
  })

  it('stops issuing requests when the session changes', async () => {
    let finish
    const remove = mocks.api.deleteSessionFile.mockReset().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const w = pane()
    await review(w)
    await w.get('[data-confirm-selected]').trigger('click')
    await w.setProps({ sessionId: 's2' })
    finish()
    await flushPromises()
    expect(remove).toHaveBeenCalledTimes(1)
    expect(w.emitted('deleted')).toBeUndefined()
    w.unmount()
  })
})
