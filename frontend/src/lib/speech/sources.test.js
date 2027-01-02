// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { config } from '../../auth.js'
import InterfaceSettings from '../../components/InterfaceSettings.vue'
import WorkspaceComposer from '../../components/workspace/WorkspaceComposer.vue'
import { orderedSources } from './order.js'
import { giveUp, resetSources, speechSources } from './sources.js'

let recognition
const setup = (sources, { browser = true } = {}) => {
  config.dictationSources = sources
  if (browser) window.webkitSpeechRecognition = class { constructor() { recognition = this } start() {} stop() {} abort() {} }
  vi.stubGlobal('navigator', { language: 'de-DE', languages: ['de-DE'], mediaDevices: { getUserMedia: vi.fn(() => new Promise(() => {})) } })
  vi.stubGlobal('MediaRecorder', window.MediaRecorder = class { static isTypeSupported() { return true } })
}
afterEach(() => { resetSources(); config.dictationSources = []; delete window.webkitSpeechRecognition; sessionStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('reads the order a hub sends, an older hub\u2019s one source, and nothing it does not know', () => {
  expect(orderedSources({ dictationMode: 'browser', dictationSources: ['browser', 'hub'] })).toEqual(['browser', 'hub'])
  expect(orderedSources({ dictationMode: 'hub' })).toEqual(['hub'])
  expect(orderedSources({ dictationMode: 'off' })).toEqual([])
  expect(orderedSources({})).toEqual([])
  expect(orderedSources({ dictationSources: ['device', 'browser', 'browser'] })).toEqual(['browser'])
  // Never from the operator's service to the vendor, whatever arrives.
  expect(orderedSources({ dictationSources: ['hub', 'browser'] })).toEqual(['hub'])
})

it('skips a browser without recognition and leaves a failed one for the rest of the visit', () => {
  setup(['browser', 'hub'], { browser: false })
  expect(speechSources.value).toEqual(['hub'])
  setup(['browser', 'hub'])
  config.dictationSources = ['browser', 'hub']
  expect(speechSources.value).toEqual(['browser', 'hub'])
  expect(giveUp('browser')).toBe(true)
  expect(speechSources.value).toEqual(['hub'])
  expect(giveUp('hub')).toBe(false)
  expect(speechSources.value).toEqual(['hub'])
})

it('keeps the only source even when it cannot work, so that its reason is shown', () => {
  setup(['browser'], { browser: false })
  expect(speechSources.value).toEqual(['browser'])
})

const dictate = async sources => {
  sessionStorage.clear()
  setup(sources)
  const wrapper = mount({ components: { WorkspaceComposer }, setup: () => ({ speechSources }),
    template: '<WorkspaceComposer session-id="one" enabled :dictation="speechSources[0] || \'off\'" />' }, { attachTo: document.body })
  wrapper.get('.voice-input').element.focus()
  await wrapper.get('.voice-input').trigger('click')
  const dialog = document.querySelector('dialog[open]')
  const notice = dialog.textContent
  dialog.querySelector('[type=submit]').click()
  await flushPromises()
  return { wrapper, notice }
}

it('moves dictation to the hub when the browser\u2019s service fails; the notice named both, once', async () => {
  const { wrapper, notice } = await dictate(['browser', 'hub'])
  expect(notice).toMatch(/browser vendor.*through this hub to the transcription service/s)
  recognition.onstart()
  recognition.onerror({ error: 'network' })
  await flushPromises()
  expect(speechSources.value).toEqual(['hub'])
  expect(wrapper.get('.voice-input + [role=status]').text()).toMatch(/now goes through this hub/)
  expect(document.activeElement.classList.contains('voice-input')).toBe(true)
  expect(wrapper.get('.voice-input').attributes('title')).toBe('Dictate message. Your voice goes to this hub’s transcription service')
  expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
  await wrapper.get('.voice-input').trigger('click')
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce()
  expect(document.querySelector('dialog[open]')).toBeNull()
  wrapper.unmount()
})

it('stays with the browser when it is the only one, and when nobody spoke', async () => {
  for (const [sources, error] of [[['browser'], 'network'], [['browser', 'hub'], 'no-speech'], [['browser', 'hub'], 'not-allowed']]) {
    const { wrapper } = await dictate(sources)
    recognition.onerror({ error })
    await flushPromises()
    expect(speechSources.value).toEqual(sources)
    wrapper.unmount()
  }
})

it('names in the settings where the voice goes now, also after a move', async () => {
  setup(['browser', 'hub'])
  const wrapper = mount(InterfaceSettings, { global: { stubs: { CommitTrailer: true } } })
  expect(wrapper.get('[data-dictation-now]').text()).toBe('On this page your voice goes to your browser’s speech service.')
  giveUp('browser')
  await flushPromises()
  expect(wrapper.get('[data-dictation-now]').text()).toMatch(/goes to this hub’s transcription service, because your browser/)
  config.dictationSources = ['hub']
  await flushPromises()
  expect(wrapper.find('[data-dictation-now]').exists()).toBe(false)
  wrapper.unmount()
})
