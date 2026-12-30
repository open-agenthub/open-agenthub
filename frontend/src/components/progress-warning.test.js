// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { provideProgressWarnings } from '../lib/progress-warning.js'
import ProgressWarning from './ProgressWarning.vue'
import ConvertSessionCard from './ConvertSessionCard.vue'
import SessionModelSwitch from './workspace/SessionModelSwitch.vue'
import { api } from '../api.js'

vi.mock('../api.js', () => ({ api: { convertSession: vi.fn(), sessionModels: vi.fn(), switchSessionModel: vi.fn() } }))

let wrapper
afterEach(() => {
  wrapper.unmount()
  vi.clearAllMocks()
})

function render() {
  wrapper = mount({
    components: { ProgressWarning, ConvertSessionCard, SessionModelSwitch },
    setup() {
      const { dialog, withheld } = provideProgressWarnings()
      withheld.add('a')
      return { dialog }
    },
    template: `<ProgressWarning ref="dialog" />
      <ConvertSessionCard :session="{ id: 'a' }" />
      <ConvertSessionCard :session="{ id: 'b' }" />
      <SessionModelSwitch :session="{ id: 'a' }" />`
  }, { attachTo: document.body })
}

it('blocks conversion until confirmed, without affecting another session', async () => {
  render()
  const [a, b] = wrapper.findAll('[data-convert-workspace]')
  await a.trigger('click')
  expect(wrapper.get('dialog .primary').text()).toBe('Convert anyway')
  await wrapper.get('dialog button').trigger('click')
  await flushPromises()
  expect(api.convertSession).not.toHaveBeenCalled()
  await b.trigger('click')
  await flushPromises()
  expect(api.convertSession).toHaveBeenCalledWith('b', expect.anything())
  await a.trigger('click')
  await wrapper.get('dialog .primary').trigger('click')
  await flushPromises()
  expect(api.convertSession).toHaveBeenCalledWith('a', expect.anything())
})

it.each(['restart', 'live'])('checks the model switch mode (%s) before asking', async switchMode => {
  api.sessionModels.mockResolvedValue({ switchMode, canSwitch: true, selected: 'old' })
  api.switchSessionModel.mockResolvedValue({ mode: switchMode, model: 'new' })
  render()
  await flushPromises()
  await wrapper.get('[data-model-switch-toggle]').trigger('click')
  await wrapper.get('[data-model-switch-input]').setValue('new')
  await wrapper.get('[data-model-switch-apply]').trigger('click')
  await flushPromises()
  if (switchMode === 'live') expect(api.switchSessionModel).toHaveBeenCalledWith('a', 'new')
  else {
    expect(wrapper.get('dialog .primary').text()).toBe('Save anyway')
    await wrapper.get('dialog').trigger('keydown', { key: 'Escape' })
    expect(api.switchSessionModel).not.toHaveBeenCalled()
  }
})

it('shows a second confirmation when the original save is no longer available', async () => {
  let warnings
  wrapper = mount({ setup() { warnings = provideProgressWarnings(); return () => null } })
  const ask = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  warnings.dialog.value = { ask }
  const request = vi.fn(async version => {
    throw Object.assign(new Error(), { code: 'save_confirmation_required', version: version ? 'second' : 'first',
      legacy: !version, reason: 'Save unavailable.', saved: new Date().toISOString() })
  })
  expect(await warnings.saveBefore('Pause', request)).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenLastCalledWith('first')
  expect(ask.mock.calls[0][1]).toContain('may be lost')
  expect(ask.mock.calls[1][1]).toContain('will probably be lost')
})

// happy-dom leaves the focus on a disabled button, so the browser's part is done by hand here;
// tests/UiRedesignProof/save-focus.mjs does it with real keys.
it.each([['refused', 'button'], ['moved on', 'other']])('gives the focus back once the button works again (%s)', async (_, expected) => {
  let warnings
  wrapper = mount({
    components: { ProgressWarning },
    setup() { warnings = provideProgressWarnings(); return { dialog: warnings.dialog } },
    template: '<ProgressWarning ref="dialog" /><button id="button" /><button id="other" />'
  }, { attachTo: document.body })
  const button = wrapper.get('#button').element
  button.focus()
  const request = vi.fn().mockRejectedValue(Object.assign(new Error('unsaved'), { code: 'save_confirmation_required', version: 'v1' }))
  const done = warnings.saveBefore('Restart', request)
  button.disabled = true
  button.blur()
  await flushPromises()
  await wrapper.get('dialog button').trigger('click')
  document.activeElement.blur()
  if (expected === 'other') wrapper.get('#other').element.focus()
  expect(await done).toBe(null)
  button.disabled = false
  await new Promise(resolve => setTimeout(resolve))
  expect(document.activeElement.id).toBe(expected)
})
