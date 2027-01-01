// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import FilesPane from './FilesPane.vue'
import BrowserPane from './BrowserPane.vue'
import SessionWorkspace from './SessionWorkspace.vue'
import UploadLine from './workspace/UploadLine.vue'
import DownloadLines from './workspace/DownloadLines.vue'
import { api, browserUrl, sharedBrowserUrl } from '../api.js'

vi.mock('../api.js', async importOriginal => {
  const actual = await importOriginal()
  return {
    ...actual,
    browserDialog: vi.fn().mockResolvedValue({ pending: null }),
    api: {
      ...actual.api,
      browserDownloads: vi.fn().mockResolvedValue([]),
      browserUploads: vi.fn().mockResolvedValue([]),
      allowUploadSite: vi.fn().mockResolvedValue(null),
      removeUploadSite: vi.fn().mockResolvedValue(null),
      decideBrowserUpload: vi.fn().mockResolvedValue(null),
      armBrowserDownload: vi.fn(),
      sessionFileCapabilities: vi.fn().mockResolvedValue({ limits: { presentationPollMilliseconds: 60_000 } }),
      listSessionFiles: vi.fn().mockResolvedValue([]),
      getFilePresentation: vi.fn().mockResolvedValue(null)
    }
  }
})
const novnc = vi.hoisted(() => ({ instances: [] }))
vi.mock('@novnc/novnc', () => ({ default: class {
  constructor(host, url) { this.host = host; this.url = url; this.listeners = {}; novnc.instances.push(this) }
  addEventListener(name, callback) { this.listeners[name] = callback }
  disconnect() { this.disconnected = true }
} }))

describe('browser workspace', () => {
  beforeEach(() => { novnc.instances.length = 0 })
  it('does not render browser chrome while stopped', () => {
    const wrapper = mount(SessionWorkspace, { props: { session: { id: 's1', browser: { phase: 'Stopped' } }, canWrite: true }, slots: { default: '<div data-terminal>terminal</div>' } })
    expect(wrapper.find('[data-browser-pane]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Start browser')
  })
  it('opens the 50/50 split when the agent starts a browser', () => {
    const wrapper = mount(SessionWorkspace, { props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true }, slots: { default: '<div data-terminal>terminal</div>' } })
    expect(wrapper.get('[data-browser-pane]').exists()).toBe(true)
    expect(wrapper.get('[data-session-split]').attributes('style')).toContain('50%')
  })
  it('sets noVNC viewOnly for viewers', async () => {
    mount(BrowserPane, { props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: false } })
    await flushPromises()
    expect(novnc.instances[0].viewOnly).toBe(true)
    expect(novnc.instances[0].scaleViewport).toBe(true)
    expect(novnc.instances[0].resizeSession).toBe(false)
  })
  it('uses authenticated and shared browser websocket routes', async () => {
    expect(await browserUrl('session / one')).toContain('/ws/sessions/session%20%2F%20one/browser')
    expect(sharedBrowserUrl('share / one')).toContain('/ws/shared/share%20%2F%20one/browser')
  })
  it('clamps keyboard resizing to the 25–75 percent range', async () => {
    const wrapper = mount(SessionWorkspace, { props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true }, slots: { default: '<div data-terminal>terminal</div>' }, global: { stubs: { BrowserPane: true } } })
    const separator = wrapper.get('[role="separator"]')
    for (let index = 0; index < 20; index += 1) await separator.trigger('keydown', { key: 'ArrowLeft' })
    expect(separator.attributes('aria-valuenow')).toBe('25')
    for (let index = 0; index < 30; index += 1) await separator.trigger('keydown', { key: 'ArrowRight' })
    expect(separator.attributes('aria-valuenow')).toBe('75')
  })
  it('reports and steps from the width the pane really has (#800 review)', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900)
    const wrapper = mount(SessionWorkspace, { props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true }, global: { stubs: { BrowserPane: true } } })
    await flushPromises()
    const separator = wrapper.get('[role="separator"]')
    expect(separator.attributes()).toMatchObject({ 'aria-valuenow': '45', 'aria-valuemax': '45' })
    await separator.trigger('keydown', { key: 'End' })
    await separator.trigger('keydown', { key: 'ArrowLeft' })
    expect(separator.attributes('aria-valuenow')).toBe('40')
    width.mockRestore()
  })
  // Opening the first pane used to rebuild the chat's side, which closed the live terminal connection.
  it('keeps the chat and the terminal mounted while panes open and close (#783)', async () => {
    const wrapper = mount(SessionWorkspace, { props: { session: { id: 's1', browser: { phase: 'Stopped' } }, canWrite: true },
      slots: { default: '<div data-chat></div>', terminal: '<div data-terminal></div>' }, global: { stubs: { BrowserPane: true, FilesPane: true, WorkspaceDiffPane: true } } })
    await flushPromises()
    const chat = wrapper.get('[data-chat]').element, terminal = wrapper.get('[data-terminal]').element
    for (const name of ['files', 'terminal', 'changes', 'chat', 'terminal']) {
      await wrapper.vm.show(name)
      await flushPromises()
      expect(wrapper.get('[data-session-split]').attributes('data-pane')).toBe(name)
      expect(wrapper.get('[data-chat]').element).toBe(chat)
      expect(wrapper.get('[data-terminal]').element).toBe(terminal)
    }
  })
  it('does not take a pane away from the person when the agent starts a browser', async () => {
    const wrapper = mount(SessionWorkspace, { props: { session: { id: 's1', browser: { phase: 'Stopped' } }, canWrite: true }, global: { stubs: { BrowserPane: true, FilesPane: true } } })
    await flushPromises()
    await wrapper.vm.show('terminal')
    await wrapper.setProps({ session: { id: 's1', browser: { phase: 'Running' } } })
    expect(wrapper.get('[data-session-split]').attributes('data-pane')).toBe('terminal')
  })
  // Issue #110: once open, the pane could only be closed by the agent or a reload.
  describe('closing the browser pane', () => {
    const mountRunning = () => mount(SessionWorkspace, {
      props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true },
      slots: { default: '<div data-terminal>terminal</div>' }, global: { stubs: { BrowserPane: true } }, attachTo: document.body
    })
    it('hides the pane without touching the lease and reopens it on request', async () => {
      const wrapper = mountRunning()
      await wrapper.vm.show('chat')
      await flushPromises()
      expect(wrapper.get('[data-session-pane]').attributes('style')).toContain('display: none')
      expect(wrapper.find('[data-terminal]').exists()).toBe(true)
      expect(novnc.instances.every(instance => !instance.disconnected)).toBe(true)
      wrapper.vm.openBrowser()
      await flushPromises()
      expect(wrapper.get('[data-session-split]').attributes('data-pane')).toBe('browser')
      wrapper.unmount()
    })
    it('closes on Escape from the pane chrome but not from the remote canvas', async () => {
      const wrapper = mount(SessionWorkspace, {
        props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true },
        slots: { default: '<div data-terminal>terminal</div>' }, global: { stubs: { BrowserPane: { template: '<section><div data-browser-canvas tabindex="0"></div></section>' } } }
      })
      await wrapper.get('[data-browser-canvas]').trigger('keydown', { key: 'Escape' })
      expect(wrapper.get('[data-session-split]').attributes('data-pane')).toBe('browser')
      await wrapper.get('[data-session-pane]').trigger('keydown', { key: 'Escape' })
      expect(wrapper.get('[data-session-split]').attributes('data-pane')).toBe('chat')
    })
    it('shows a new lease again after the hidden one stopped', async () => {
      const wrapper = mountRunning()
      await wrapper.vm.show('chat')
      await flushPromises()
      await wrapper.setProps({ session: { id: 's1', browser: { phase: 'Stopped' } } })
      await wrapper.setProps({ session: { id: 's1', browser: { phase: 'Running' } } })
      expect(wrapper.get('[data-session-split]').attributes('data-pane')).toBe('browser')
      wrapper.unmount()
    })
  })
})

it('arms one download, cancels and opens a completed file from the chat', async () => {
  const rows = [{ transferId: 'earlier', state: 'complete', name: 'invoice.pdf', fileId: 'one',
    site: 'https://example.com', size: 1024, discarded: 1 }]
  api.browserDownloads.mockImplementation(async () => [...rows])
  api.armBrowserDownload.mockImplementation(async (_, id) => {
    if (id) rows.shift()
    else rows.unshift({ transferId: 'next', viewer: true, state: 'armed' })
    return { value: id ? { cancelled: true } : { transferId: 'next' } }
  })
  const wrapper = mount(SessionWorkspace, {
    props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true },
    slots: { default: DownloadLines }
  })
  await flushPromises()
  novnc.instances.at(-1).listeners.connect()
  await flushPromises()
  const button = wrapper.get('[data-save-download]')
  expect(button.attributes('aria-pressed')).toBe('false')
  await button.trigger('click')
  await flushPromises()
  expect(button.attributes('aria-pressed')).toBe('true')
  await button.trigger('click')
  await flushPromises()
  expect(api.armBrowserDownload).toHaveBeenLastCalledWith('s1', 'next')
  expect(button.attributes('aria-pressed')).toBe('false')
  expect(wrapper.get('[data-download]').text()).toContain('invoice.pdf')
  expect(wrapper.get('[data-download]').text()).toContain('1 discarded')
  await wrapper.get('[data-download] button').trigger('click')
  expect(wrapper.getComponent(FilesPane).props('selectedId')).toBe('one')
  expect(wrapper.get('[data-session-split]').attributes('data-pane')).toBe('files')
  wrapper.unmount()
  api.browserDownloads.mockResolvedValue([])
})

it.each([[false, null], [true, 'shared']])('leaves download controls out for viewers and links', async (canWrite, sharedToken) => {
  const wrapper = mount(SessionWorkspace, { props: {
    session: { id: 's1', browser: { phase: 'Running' } }, canWrite, sharedToken
  } })
  await flushPromises()
  novnc.instances.at(-1).listeners.connect()
  await flushPromises()
  expect(wrapper.find('[data-save-download]').exists()).toBe(false)
  wrapper.unmount()
})

it('identifies earlier failures and displays the effective file limit', async () => {
  api.browserDownloads.mockResolvedValueOnce([
    { transferId: 'limit', state: 'failed', reason: 'too_large', name: 'invoice.zip', limitBytes: 12345 },
    { transferId: 'generated', state: 'failed', reason: 'page_generated_file' }
  ])
  const wrapper = mount(SessionWorkspace, {
    props: { session: { id: 's1', browser: { phase: 'Stopped' } } },
    slots: { default: DownloadLines }
  })
  await flushPromises()
  expect(wrapper.get('summary').text()).toBe('1 earlier download, not saved')
  expect(wrapper.text()).toContain('invoice.zip was not saved')
  expect(wrapper.text()).toContain('12345 B limit for Files')
  expect(wrapper.text()).toContain('The file created by this page was not saved.')
  expect(wrapper.findAll('[data-download] svg.failed')).toHaveLength(2)
  expect(wrapper.find('[data-download] button').exists()).toBe(false)
  wrapper.unmount()
})

it('keeps the active download notice with the return button', async () => {
  api.armBrowserDownload.mockResolvedValueOnce({ error: 'download_busy' })
  const wrapper = mount(SessionWorkspace, {
    props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true }
  })
  wrapper.getComponent(BrowserPane).vm.$emit('popout-change', true)
  await flushPromises()
  await wrapper.get('.browser-return [data-save-download]').trigger('click')
  await flushPromises()
  expect(wrapper.get('.browser-return').text()).toContain('Another download is in progress.')
  wrapper.unmount()
})

it.each(['unmount', 'return'])('only refreshes the current view after an arm response (%s)', async mode => {
  const request = Promise.withResolvers()
  api.armBrowserDownload.mockReturnValueOnce(request.promise)
  const session = id => ({ id, browser: { phase: 'Running' } })
  const wrapper = mount(SessionWorkspace, { props: { session: session('one'), canWrite: true } })
  await flushPromises()
  novnc.instances.at(-1).listeners.connect()
  await flushPromises()
  await wrapper.get('[data-save-download]').trigger('click')
  if (mode === 'unmount') wrapper.unmount()
  else {
    await wrapper.setProps({ session: session('two') })
    await wrapper.setProps({ session: session('one') })
  }
  await flushPromises()
  const reads = api.browserDownloads.mock.calls.length
  request.resolve({ value: { transferId: 'earlier' } })
  await flushPromises()
  expect(api.browserDownloads.mock.calls).toHaveLength(reads)
  if (mode !== 'unmount') wrapper.unmount()
})

it('explains how to arm after a navigation without claiming a timeout', async () => {
  api.browserDownloads.mockResolvedValueOnce([
    { transferId: 'page', state: 'failed', reason: 'download_not_started' }
  ])
  const wrapper = mount(SessionWorkspace, {
    props: { session: { id: 's1', browser: { phase: 'Stopped' } } },
    slots: { default: DownloadLines }
  })
  await flushPromises()
  expect(wrapper.text()).toContain('Open the page with the file, then press Save next download again.')
  expect(wrapper.text()).not.toContain('60 seconds')
  wrapper.unmount()
})

it('shows the website and selection and asks again for a new upload', async () => {
  const request = { id: 'one', state: 'pending', site: 'https://example.com:8443', label: 'Choose',
    items: [{ name: 'one.csv', size: 12 }, { fileId: 'two', name: 'two.csv', size: 15 }] }
  api.browserUploads.mockResolvedValueOnce([request]).mockResolvedValueOnce([{ ...request, id: 'next' }])
  const wrapper = mount(SessionWorkspace, {
    props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true }
  })
  await flushPromises()
  const card = wrapper.get('[data-upload-card]')
  expect(card.text()).toContain(request.site)
  expect(card.text()).toContain('Field text from the page: “Choose”')
  expect(card.findAll('li')).toHaveLength(2)
  await card.get('button.primary').trigger('click')
  await flushPromises()
  expect(api.decideBrowserUpload).toHaveBeenCalledWith('one', true)
  await wrapper.get('[data-upload-card] button:not(.primary)').trigger('click')
  await flushPromises()
  expect(api.decideBrowserUpload).toHaveBeenCalledWith('next', false)
  wrapper.unmount()
})

it('finishes arming a download when an upload decision refreshes the same view', async () => {
  let finish
  api.armBrowserDownload.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  api.browserUploads.mockResolvedValueOnce([{ id: 'one', state: 'pending', site: 'https://example.com',
    items: [{ name: 'one.csv', size: 12 }] }])
  const wrapper = mount(SessionWorkspace, {
    props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true }
  })
  await flushPromises()
  novnc.instances.at(-1).listeners.connect()
  await flushPromises()
  const button = wrapper.get('[data-save-download]')
  await button.trigger('click')
  await wrapper.get('[data-upload-card] button:not(.primary)').trigger('click')
  await flushPromises()
  finish({ value: { transferId: 'new' } })
  await flushPromises()
  expect(button.element.disabled).toBe(false)
  expect(wrapper.find('[data-upload-card]').exists()).toBe(false)
  wrapper.unmount()
})

it('offers one selection first and lets the owner see and remove website permission', async () => {
  const request = { id: 'one', state: 'pending', site: 'https://example.com:8443', canAllowSite: true,
    items: [{ name: 'one.csv', size: 12 }] }
  const line = { ...request, id: 'two', state: 'uploaded', byPermission: true }
  api.browserUploads.mockResolvedValueOnce({ uploads: [request], sites: [] })
    .mockResolvedValueOnce({ uploads: [line, { ...line, id: 'one' }], sites: [{ id: 'grant', site: request.site }] })
    .mockResolvedValueOnce({ uploads: [line], sites: [] })
  const wrapper = mount(SessionWorkspace, {
    props: { session: { id: 's1', browser: { phase: 'Running' } }, canWrite: true },
    slots: { default: DownloadLines }
  })
  await flushPromises()
  const card = wrapper.get('[data-upload-card]')
  expect(card.text()).toContain('without asking until this session restarts')
  const buttons = card.findAll('button')
  expect(buttons.map(b => b.text())).toEqual(['Only this time', 'Allow until restart', 'Decline'])
  expect(buttons[0].classes()).toContain('primary')
  expect(buttons[1].classes()).not.toContain('primary')
  await buttons[1].trigger('click')
  await flushPromises()
  expect(api.allowUploadSite).toHaveBeenCalledWith('one')
  const latest = wrapper.get('[data-upload][role="status"]')
  for (const text of ['Uploaded', request.site, 'one.csv', '12 B', 'Sent without asking'])
    expect(latest.text()).toContain(text)
  await wrapper.get('[data-upload-sites] button').trigger('click')
  await flushPromises()
  expect(api.removeUploadSite).toHaveBeenCalledWith('grant')
  expect(wrapper.find('[data-upload-sites]').exists()).toBe(false)
  expect(wrapper.get('[data-upload]').text()).toContain('one.csv')
  await wrapper.setProps({ session: { id: 's1', sharedBy: 'alice', browser: { phase: 'Running' } } })
  await flushPromises()
  expect(wrapper.find('[data-upload]').exists()).toBe(false)
  wrapper.unmount()
})

const granted = { uploads: [], sites: [{ id: 'grant', site: 'https://example.com' }] }
const stopped = { id: 's1', phase: 'Running', browser: { phase: 'Stopped' } }

it('keeps Remove through a browser stop and retries an older reply only until the sites are known', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  api.browserUploads.mockResolvedValueOnce(granted).mockResolvedValueOnce([]).mockResolvedValueOnce(granted)
  const wrapper = mount(SessionWorkspace, {
    props: { session: { ...stopped, browser: { phase: 'Running' } }, canWrite: true }
  })
  try {
    await flushPromises()
    expect(wrapper.get('[data-upload-sites]').text()).toContain('Remove')
    await wrapper.setProps({ session: stopped })
    await flushPromises()
    expect(wrapper.get('[data-upload-sites]').text()).toContain('Remove')
    const reads = api.browserUploads.mock.calls.length
    await vi.advanceTimersByTimeAsync(15000)
    expect(api.browserUploads.mock.calls).toHaveLength(reads + 1)
    await vi.advanceTimersByTimeAsync(30000)
    expect(api.browserUploads.mock.calls).toHaveLength(reads + 1)
    api.browserUploads.mockResolvedValueOnce({ uploads: [], sites: [] })
    await wrapper.setProps({ session: { ...stopped, executionGeneration: 2 } })
    await flushPromises()
    expect(wrapper.find('[data-upload-sites]').exists()).toBe(false)
  } finally { wrapper.unmount(); vi.useRealTimers() }
})

it('shows Remove when download history fails and clears it on a change of access', async () => {
  api.browserDownloads.mockRejectedValueOnce(new Error('offline'))
  api.browserUploads.mockResolvedValueOnce(granted)
  const wrapper = mount(SessionWorkspace, { props: { session: stopped, canWrite: true } })
  try {
    await flushPromises()
    expect(wrapper.get('[data-upload-sites]').text()).toContain('Remove')
    await wrapper.setProps({ canWrite: false })
    expect(wrapper.find('[data-upload-sites]').exists()).toBe(false)
  } finally { wrapper.unmount() }
})

it('recovers a stopped session after a failed sites read and refreshes on resume', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  api.browserUploads.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(granted)
  const wrapper = mount(SessionWorkspace, { props: { session: stopped, canWrite: true } })
  try {
    await flushPromises()
    await vi.advanceTimersByTimeAsync(15000)
    expect(wrapper.get('[data-upload-sites]').text()).toContain('Remove')
    api.browserUploads.mockResolvedValueOnce({ uploads: [], sites: [] })
    await wrapper.setProps({ session: { ...stopped, phase: 'Pending' } })
    await flushPromises()
    expect(wrapper.find('[data-upload-sites]').exists()).toBe(false)
  } finally { wrapper.unmount(); vi.useRealTimers() }
})

it.each(['uploaded', 'sending', 'unconfirmed', 'cancelled', 'changed', 'page_changed'])(
  'describes a %s transfer under website permission', state => {
    const row = { state, site: 'https://example.com', items: [], byPermission: true }
    const wrapper = mount(UploadLine, { props: { row } })
    expect(wrapper.text()).toContain(state === 'uploaded'
      ? 'Sent without asking' : 'Allowed without asking')
    wrapper.unmount()
  })

it('refreshes known sites after a session restart without a browser summary', async () => {
  api.browserUploads.mockResolvedValueOnce(granted).mockResolvedValueOnce({ uploads: [], sites: [] })
  const wrapper = mount(SessionWorkspace, { props: { session: stopped, canWrite: true } })
  try {
    await flushPromises()
    expect(wrapper.get('[data-upload-sites]').text()).toContain('Remove')
    await wrapper.setProps({ session: { id: 's1', phase: 'Pending' } })
    await flushPromises()
    expect(wrapper.find('[data-upload-sites]').exists()).toBe(false)
  } finally { wrapper.unmount() }
})

it.each([undefined, { phase: 'Stopped' }])('refreshes routine receipts once on activity and return with browser %o', async browser => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const session = { browser, id: 'routine', mode: 'Scheduled', phase: 'Succeeded', lastActivityAt: '2026-01-01T10:00:00Z' }
  const wrapper = mount(SessionWorkspace, { props: { session, canWrite: true } })
  try {
    await flushPromises()
    const reads = () => api.browserUploads.mock.calls.filter(([id]) => id === session.id).length
    const before = reads()
    const downloads = () => api.browserDownloads.mock.calls.filter(([id]) => id === session.id).length
    const initialDownloads = downloads()
    await wrapper.setProps({ session: { ...session, lastActivityAt: '2026-01-02T10:00:00Z' } })
    await flushPromises()
    expect(reads()).toBe(before + 1)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(reads()).toBe(before + 2)
    await vi.advanceTimersByTimeAsync(60000)
    expect(reads()).toBe(before + 2)
    expect(downloads()).toBe(initialDownloads)
  } finally { wrapper.unmount(); vi.useRealTimers() }
})
