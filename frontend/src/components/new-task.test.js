// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import NewSessionDialog from './NewSessionDialog.vue'
const mocks = vi.hoisted(() => ({ api: {}, config: { browserEnabled: true } }))
vi.mock('../api.js', () => ({ api: mocks.api, config: mocks.config }))
vi.mock('../auth.js', () => ({ auth: {}, config: mocks.config }))

const RepoPicker = { emits: ['update:modelValue'], template: `<button data-pick-repo @click="$emit('update:modelValue', [{ url: 'https://example.com/a.git' }])"></button>` }
async function page(props = {}) {
  const wrapper = mount(NewSessionDialog, { props: { projects: [], embedded: true, ...props }, attachTo: document.body, global: { stubs: { RepoPicker, AgentDecisionCard: true } } })
  await flushPromises()
  return wrapper
}
const sent = () => mocks.api.createSession.mock.calls.at(-1)[0]
const submit = async wrapper => { await wrapper.get('[data-submit]').trigger('click'); await flushPromises() }
beforeEach(() => {
  mocks.config.browserEnabled = true
  Object.assign(mocks.api, { sessionDefaults: vi.fn().mockResolvedValue({ autoApprove: false }), getCredentialStatus: vi.fn().mockResolvedValue({ claudeSubscription: true, anthropicApiKey: true }),
    listProviderAccounts: vi.fn().mockResolvedValue({}), getAllowedAgents: vi.fn().mockResolvedValue({ agents: ['Claude'] }), mcpServers: vi.fn().mockResolvedValue([]), listSecrets: vi.fn().mockResolvedValue([]),
    previewSchedule: vi.fn().mockResolvedValue({ nextRunAt: null }), createSession: vi.fn().mockResolvedValue({ id: 'n1' }) })
})

describe('New task page (#783)', () => {
  it('starts a described task now, named by its first words, with the rules as an instruction', async () => {
    const wrapper = await page()
    await wrapper.get('[data-new-task]').setValue('Compare kettle prices at example.com. Keep it short.')
    expect(wrapper.get('[data-submit]').text()).toBe('Start task')
    await submit(wrapper)
    expect(sent()).toMatchObject({ title: 'Compare kettle prices at example.com', mode: 'Interactive', schedule: null })
    expect(sent().systemPrompt).toContain('stop and ask the person first')
    wrapper.unmount()
  })
  it('drops an unticked rule and keeps the person\'s own instructions', async () => {
    const wrapper = await page()
    await wrapper.get('[data-system-prompt]').setValue('Be brief.')
    await wrapper.get('[data-rule="spend"]').setValue(false)
    await submit(wrapper)
    expect(sent().systemPrompt).toMatch(/^Be brief\.\n\nBefore you send/)
    expect(sent().systemPrompt).not.toContain('spend money')
    wrapper.unmount()
  })
  it('refuses browser work as a routine with the reason, both ways round', async () => {
    const wrapper = await page()
    expect(wrapper.get('[data-when="routine"]').element.disabled).toBe(true)
    expect(wrapper.get('[data-routine-blocked]').text()).toContain('a routine has no browser')
    await wrapper.get('[data-kind="research"]').trigger('click')
    await wrapper.get('[data-when="routine"]').trigger('click')
    expect(wrapper.get('[data-kind="browser"]').element.disabled).toBe(true)
    expect(wrapper.get('[data-kind="browser"]').text()).toContain('Use Research')
    wrapper.unmount()
  })
  it('saves a routine said in words, and tells the agent not to instead of to ask', async () => {
    const wrapper = await page({ initialMode: 'Scheduled' })
    await wrapper.get('[data-routine-repeat]').setValue('1 * *')
    await wrapper.get('[data-routine-time]').setValue('07:30')
    await wrapper.get('[data-new-task]').setValue('Write the report')
    expect(wrapper.get('[data-new-rules] legend').text()).toBe('Tell the agent not to')
    expect(wrapper.find('[data-autonomous]').exists()).toBe(false)
    expect(wrapper.get('[data-submit]').text()).toBe('Save routine')
    await submit(wrapper)
    expect(sent()).toMatchObject({ mode: 'Scheduled', schedule: '30 7 1 * *' })
    expect(sent().systemPrompt).toMatch(/^Nobody can answer you during this run/)
    wrapper.unmount()
  })
  it('shows what the agent receives, and points at a routine whose task contradicts a rule', async () => {
    const wrapper = await page({ initialMode: 'Scheduled' })
    await wrapper.get('[data-new-task]').setValue('Write the report and send it to the team.')
    const preview = wrapper.get('[data-rules-preview] p')
    expect(preview.text()).toContain('Do not send or submit anything, spend money or delete anything.')
    expect(wrapper.get('[data-rule-conflict]').text()).toContain('asks the agent to “send”')
    expect(wrapper.get('[data-rule="send"]').element.checked).toBe(true)
    await submit(wrapper)
    expect(sent().systemPrompt).toBe(preview.text())
    await wrapper.get('[data-rule="send"]').setValue(false)
    expect(wrapper.find('[data-rule-conflict]').exists()).toBe(false)
    expect(preview.text()).not.toContain('send')
    // Now, the person can be asked: no contradiction.
    await wrapper.get('[data-rule="send"]').setValue(true)
    await wrapper.get('[data-when="now"]').trigger('click')
    expect(wrapper.find('[data-rule-conflict]').exists()).toBe(false)
    wrapper.unmount()
  })
  it('keeps a cron expression the words cannot say', async () => {
    const wrapper = await page({ initialMode: 'Scheduled', initialSchedule: '*/20 8-18 * * 1-5' })
    expect(wrapper.get('[data-routine-repeat]').element.value).toBe('custom')
    expect(wrapper.find('[data-routine-time]').exists()).toBe(false)
    await wrapper.get('[data-new-task]').setValue('Check')
    await submit(wrapper)
    expect(sent().schedule).toBe('*/20 8-18 * * 1-5')
    wrapper.unmount()
  })
  it('fills in an example and will not schedule it with [parts] still open', async () => {
    const wrapper = await page({ initialMode: 'Scheduled' })
    await wrapper.get('[data-example]').trigger('click')
    await flushPromises()
    const box = wrapper.get('[data-new-task]').element
    expect(document.activeElement).toBe(box)
    expect(box.value.slice(box.selectionStart, box.selectionEnd)).toBe('[product]')
    await submit(wrapper)
    expect(mocks.api.createSession).not.toHaveBeenCalled()
    expect(wrapper.get('[role=alert]').text()).toContain('[country]')
    wrapper.unmount()
  })
  it('never hides a picked repository', async () => {
    const wrapper = await page()
    const card = wrapper.get('[data-new-repositories]')
    expect(card.isVisible()).toBe(false)
    await wrapper.get('[data-kind="code"]').trigger('click')
    await wrapper.get('[data-pick-repo]').trigger('click')
    await wrapper.get('[data-kind="research"]').trigger('click')
    expect(card.isVisible()).toBe(true)
    wrapper.unmount()
  })
  it('opens the details when the hub refuses, so the reason is not about something hidden', async () => {
    mocks.api.createSession.mockRejectedValue(new Error('That image is not allowed.'))
    const wrapper = await page()
    expect(wrapper.get('[data-new-more]').attributes('open')).toBeUndefined()
    await submit(wrapper)
    expect(wrapper.get('[data-new-more]').attributes('open')).toBeDefined()
    wrapper.unmount()
  })
  it('says why browser work is missing where the instance has no browser', async () => {
    mocks.config.browserEnabled = false
    const wrapper = await page()
    expect(wrapper.get('[data-kind="browser"]').text()).toContain('switched off on this instance')
    expect(wrapper.get('[data-kind="research"]').attributes('aria-pressed')).toBe('true')
    wrapper.unmount()
  })
})
