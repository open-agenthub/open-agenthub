// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils'
import { describe, it, expect, vi } from 'vitest'
import SessionModelSwitch from './SessionModelSwitch.vue'
import lists from '../../lib/fixtures/cli-model-lists.json'

const catalog = (overrides = {}) => ({
  freshness: 'fresh', fetchedAt: new Date().toISOString(), selected: 'gpt-6.1-sol', selectedListed: true,
  switchMode: 'live', canSwitch: true,
  catalog: { state: 'ok', verified: true, source: 'cli', models: [{ id: 'gpt-6.1-sol', isDefault: true }, { id: 'gpt-6-luna' }] },
  ...overrides
})
const session = { id: 's1', agent: 'Codex', modelName: 'gpt-6.1-sol' }

function client(overrides = {}) {
  return { sessionModels: vi.fn().mockResolvedValue(catalog()), switchSessionModel: vi.fn(), ...overrides }
}

async function opened(props) {
  const wrapper = mount(SessionModelSwitch, { props, attachTo: document.body })
  await flushPromises()
  await wrapper.get('[data-model-switch-toggle]').trigger('click')
  return wrapper
}

describe('session model switch', () => {
  it.each([
    ['restart', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-6-luna'],
    ['restart', null, 'gpt-6-luna', 'gpt-6-luna'],
    ['live', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-6.1-sol']
  ])('allows %s with selected %s and reported %s to pick %s', async (switchMode, selected, reportedModel, pick) => {
    const api = client({ sessionModels: vi.fn().mockResolvedValue(catalog({ switchMode, selected })),
      switchSessionModel: vi.fn().mockResolvedValue({ mode: switchMode, model: pick }) })
    const wrapper = await opened({ session: { ...session, modelName: selected, reportedModel }, client: api })
    const option = id => wrapper.get(`[data-model-switch-option="${id}"]`)
    await option(pick).trigger('click')
    await flushPromises()
    expect(api.switchSessionModel).toHaveBeenCalledWith('s1', pick)
    wrapper.unmount()
  })

  it('distinguishes the next start from the model answering now', async () => {
    const wrapper = await opened({ session: { ...session, reportedModel: 'gpt-6-luna' },
      client: client({ sessionModels: vi.fn().mockResolvedValue(catalog({ switchMode: 'restart' })) }) })
    expect(wrapper.get('[data-model-switch-option="gpt-6-luna"]').text()).toContain('in use')
    expect(wrapper.get('[data-model-switch-option="gpt-6.1-sol"]').text()).toContain('from the next restart')
    wrapper.unmount()
  })

  it('uses the exact resolved id for an alias, keeping unrelated ids literal', async () => {
    const view = catalog({ selected: 'opus', catalog: { models: [
      { id: 'default', isDefault: true, label: 'Default (recommended)', resolvedId: 'claude-opus-5-6' },
      { id: 'opus', label: 'Opus', resolvedId: 'claude-opus-5-6' }
    ] } })
    const wrapper = await opened({ session: { ...session, reportedModel: 'claude-opus-5-6' },
      client: client({ sessionModels: vi.fn().mockResolvedValue(view) }) })
    expect(wrapper.get('[data-model-current]').text()).toBe('Opus')
    expect(wrapper.get('[data-model-report]').text()).toBe('Opus · claude-opus-5-6')
    await wrapper.setProps({ session: { ...session, reportedModel: 'claude-opus-5-5' } })
    expect(wrapper.get('[data-model-current]').text()).toBe('claude-opus-5-5')
    wrapper.unmount()
  })

  it('displays the reported label without copying the report into the model choice', async () => {
    const view = catalog()
    view.catalog.models[1].label = 'Luna'
    const api = client({ sessionModels: vi.fn().mockResolvedValue(view) })
    const wrapper = await opened({ session: { ...session, reportedModel: 'gpt-6-luna' }, client: api })
    expect(wrapper.get('[data-model-current]').text()).toBe('Luna')
    expect(wrapper.get('[data-model-report]').text()).toContain('Selected: gpt-6.1-sol')
    expect(wrapper.get('[data-model-switch-input]').element.value).toBe(session.modelName)
    await wrapper.setProps({ session: { ...session, reportedModel: 'different' } })
    expect(wrapper.get('[data-model-current]').text()).toBe('different')
    expect(api.switchSessionModel).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps the default visible for a viewer and drops the previous report on restart', async () => {
    const api = client({ sessionModels: vi.fn().mockResolvedValue(catalog({ selected: null, canSwitch: false })) })
    const wrapper = mount(SessionModelSwitch, { props: { session: { id: 's1', reportedModel: 'demo' }, client: api } })
    await flushPromises()
    expect(wrapper.get('[data-model-readonly]').attributes('title')).toContain('demo · CLI default')
    await wrapper.setProps({ session: { id: 's1' } })
    expect(wrapper.get('[data-model-current]').text()).toBe('CLI default')
    wrapper.unmount()
  })

  it('switches live, shows the agent\'s confirmation and the new model', async () => {
    const api = client({ switchSessionModel: vi.fn().mockResolvedValue({ model: 'gpt-6-luna', mode: 'live', confirmation: '• Model changed to gpt-6-luna medium' }) })
    const wrapper = await opened({ session, client: api })
    expect(wrapper.get('[data-model-switch-mode]').text()).toMatch(/running conversation/)
    await wrapper.get('[data-model-switch-option="gpt-6-luna"]').trigger('click')
    await wrapper.get('[data-model-switch-apply]').trigger('click')
    await flushPromises()
    expect(api.switchSessionModel).toHaveBeenCalledWith('s1', 'gpt-6-luna')
    expect(wrapper.get('[data-model-switch-result]').text()).toBe('Now on gpt-6-luna. The agent said: “• Model changed to gpt-6-luna medium”')
    expect(wrapper.get('[data-model-current]').text()).toBe('gpt-6-luna')
    expect(wrapper.emitted('switched')).toHaveLength(1)
    wrapper.unmount()
  })

  it('holds the button while a turn runs, and says why', async () => {
    const api = client()
    const wrapper = await opened({ session, busy: 'turn_running', client: api })
    await wrapper.get('[data-model-switch-option="gpt-6-luna"]').trigger('click')
    expect(wrapper.get('[data-model-switch-apply]').element.disabled).toBe(true)
    expect(wrapper.get('[data-model-switch-busy]').text()).toMatch(/working/)
    // Storing for a restart switches nothing now, so a running turn does not hold it.
    api.sessionModels.mockResolvedValue(catalog({ switchMode: 'restart' }))
    const restart = await opened({ session: { ...session, id: 's2', agent: 'Cursor' }, busy: 'turn_running', client: api })
    await restart.get('[data-model-switch-input]').setValue('gpt-6')
    expect(restart.get('[data-model-switch-apply]').element.disabled).toBe(false)
    expect(restart.get('[data-model-switch-apply]').text()).toBe('Save for restart')
    expect(restart.get('[data-model-switch-mode]').text()).toMatch(/next restart/)
    wrapper.unmount(); restart.unmount()
  })

  it('switches with one click on a listed model, and not while a turn runs (#783)', async () => {
    const api = client({ switchSessionModel: vi.fn().mockResolvedValue({ model: 'gpt-6-luna', mode: 'live' }) })
    const wrapper = await opened({ session, client: api, busy: 'turn_running' })
    const option = wrapper.get('[data-model-switch-option="gpt-6-luna"]')
    expect(option.element.disabled).toBe(true)
    await wrapper.setProps({ busy: '' })
    await option.trigger('click')
    await flushPromises()
    expect(api.switchSessionModel).toHaveBeenCalledTimes(1)
    expect(option.attributes('aria-pressed')).toBe('true')
    wrapper.unmount()
  })

  it('reports a refusal in words and keeps the old model', async () => {
    const refusal = Object.assign(new Error('model_refused'), { status: 422, code: 'model_refused', detail: "Model 'mock-b' is unavailable" })
    const api = client({ switchSessionModel: vi.fn().mockRejectedValue(refusal) })
    const wrapper = await opened({ session, client: api })
    await wrapper.get('[data-model-switch-input]').setValue('mock-b')
    await wrapper.get('[data-model-switch-apply]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-model-switch-result]').attributes('data-code')).toBe('model_refused')
    expect(wrapper.get('[data-model-switch-result]').text()).toMatch(/refused this model.*mock-b' is unavailable/)
    expect(wrapper.get('[data-model-current]').text()).toBe('gpt-6.1-sol')
    wrapper.unmount()
  })

  it('shows viewers the model without a way to change it', async () => {
    const api = client({ sessionModels: vi.fn().mockResolvedValue(catalog({ canSwitch: false })) })
    const wrapper = mount(SessionModelSwitch, { props: { session, client: api } })
    await flushPromises()
    expect(wrapper.find('[data-model-switch-toggle]').exists()).toBe(false)
    expect(wrapper.get('[data-model-readonly]').text()).toContain('gpt-6.1-sol')
    expect(api.switchSessionModel).not.toHaveBeenCalled()
  })

  it('refuses ids the hub would refuse before sending them', async () => {
    const api = client()
    const wrapper = await opened({ session, client: api })
    for (const id of ['two words', '-c', '']) {
      await wrapper.get('[data-model-switch-input]').setValue(id)
      expect(wrapper.get('[data-model-switch-apply]').element.disabled).toBe(true)
    }
    // The current model again is no switch.
    await wrapper.get('[data-model-switch-input]').setValue('gpt-6.1-sol')
    expect(wrapper.get('[data-model-switch-apply]').element.disabled).toBe(true)
    wrapper.unmount()
  })
})

describe('hint at a newer model of the same family (#998)', () => {
  const older = { ...session, modelName: 'gpt-6.1-sol', reportedModel: 'gpt-6.1-sol', resolvedCredentialId: 'A' }
  const answer = (overrides = {}) => vi.fn().mockResolvedValue(catalog({
    catalog: { state: 'ok', verified: true, source: 'cli', models: lists.codex.models }, ...overrides }))

  it('marks the button, names the model for a tooltip and a screen reader, and switches on one tap', async () => {
    const api = client({ sessionModels: answer(), switchSessionModel: vi.fn().mockResolvedValue({ mode: 'live', model: 'gpt-6.2-sol' }) })
    const wrapper = await opened({ session: older, client: api })
    const chip = wrapper.get('[data-model-switch-toggle]')
    expect(wrapper.find('[data-model-newer-mark]').exists()).toBe(true)
    expect(chip.attributes('aria-label')).toBe('Model: GPT-6.1-Sol · gpt-6.1-sol · newer: GPT-6.2-Sol')
    expect(chip.attributes('title')).toContain('newer: GPT-6.2-Sol')
    expect(chip.text()).toBe('GPT-6.1-Sol')
    const hint = wrapper.get('[data-model-newer]')
    expect(hint.text()).toContain('Switch to GPT-6.2-Sol')
    expect(hint.text()).not.toContain('restart')
    hint.element.focus()
    await hint.trigger('click')
    await flushPromises()
    expect(api.switchSessionModel).toHaveBeenCalledWith('s1', 'gpt-6.2-sol')
    expect(wrapper.find('[data-model-newer], [data-model-newer-mark]').exists()).toBe(false)
    expect(document.activeElement?.dataset.modelSwitchOption).toBe('gpt-6.2-sol')
    wrapper.unmount()
  })

  it('says that it applies from the next restart, and goes once it is saved for that', async () => {
    const api = client({ sessionModels: answer({ switchMode: 'restart' }), switchSessionModel: vi.fn().mockResolvedValue({ mode: 'restart', model: 'gpt-6.2-sol' }) })
    const wrapper = await opened({ session: older, client: api })
    expect(wrapper.get('[data-model-switch-toggle]').attributes('aria-label')).toContain('newer: GPT-6.2-Sol, from the next restart')
    expect(wrapper.get('[data-model-newer]').text()).toContain('from the next restart')
    await wrapper.get('[data-model-newer]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-model-newer], [data-model-newer-mark]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('waits for the end of a turn like every other pick', async () => {
    const wrapper = await opened({ session: older, busy: 'turn_running', client: client({ sessionModels: answer() }) })
    expect(wrapper.get('[data-model-newer]').element.disabled).toBe(true)
    wrapper.unmount()
  })

  describe('when a session without a pinned account resumes on another default account', () => {
    const on = account => ({ ...older, modelName: null, credentialId: null, resolvedCredentialId: account })
    const list = models => catalog({ selected: null, catalog: { state: 'ok', verified: true, source: 'cli', models } })
    const has = list(lists.codex.models)
    const lacks = list(lists.codex.models.filter(model => model.id !== 'gpt-6.2-sol'))
    const held = () => { let answer; return { promise: new Promise(resolve => { answer = resolve }), answer: value => answer(value) } }

    it('drops the old hint at once and follows the new list', async () => {
      const second = held()
      const sessionModels = vi.fn().mockResolvedValueOnce(has).mockReturnValueOnce(second.promise)
      const wrapper = mount(SessionModelSwitch, { props: { session: on('A'), client: client({ sessionModels }) } })
      await flushPromises()
      expect(wrapper.html()).toContain('newer: GPT-6.2-Sol')
      await wrapper.setProps({ session: on('B') })
      expect(sessionModels).toHaveBeenCalledTimes(2)
      expect(wrapper.html()).not.toContain('GPT-6.2-Sol')
      second.answer(lacks)
      await flushPromises()
      expect(wrapper.find('[data-model-switch-toggle]').exists()).toBe(true)
      expect(wrapper.html()).not.toContain('GPT-6.2-Sol')
      wrapper.unmount()
    })

    it('ignores a list that was still being read for the old account', async () => {
      const first = held()
      const sessionModels = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(lacks)
      const wrapper = mount(SessionModelSwitch, { props: { session: on('A'), client: client({ sessionModels }) } })
      await wrapper.setProps({ session: on('B') })
      await flushPromises()
      first.answer(has)
      await flushPromises()
      expect(wrapper.html()).not.toContain('GPT-6.2-Sol')
      wrapper.unmount()
    })

    describe('for a collaborator, who is not told the account', () => {
      const shared = { ...older, modelName: null, resolvedCredentialId: undefined }

      it('shows no dot, and offers the switch only from the list read for this opening', async () => {
        // The tab slept through the restart on B: the report is the same, nothing on the session changed.
        const second = held()
        const api = client({ sessionModels: vi.fn().mockResolvedValueOnce(has).mockReturnValueOnce(second.promise) })
        const wrapper = mount(SessionModelSwitch, { props: { session: { ...shared, reportedModel: null }, client: api }, attachTo: document.body })
        await flushPromises()
        await wrapper.setProps({ session: { ...shared } })
        const chip = wrapper.get('[data-model-switch-toggle]')
        expect(wrapper.find('[data-model-newer-mark]').exists()).toBe(false)
        expect(chip.attributes('aria-label')).not.toContain('newer')
        await chip.trigger('click')
        expect(wrapper.find('[data-model-newer]').exists()).toBe(false)
        expect(api.switchSessionModel).not.toHaveBeenCalled()
        second.answer(lacks)
        await flushPromises()
        expect(wrapper.find('[data-model-newer]').exists()).toBe(false)
        wrapper.unmount()
      })

      it('offers it once that list has it', async () => {
        const wrapper = await opened({ session: shared, client: client({ sessionModels: vi.fn().mockResolvedValue(has) }) })
        await flushPromises()
        expect(wrapper.get('[data-model-newer]').text()).toContain('GPT-6.2-Sol')
        expect(wrapper.find('[data-model-newer-mark].chip, .chip [data-model-newer-mark]').exists()).toBe(false)
        wrapper.unmount()
      })
    })

    it('holds the entry back on every opening until the list is there, for the owner too', async () => {
      const again = held()
      const wrapper = await opened({ session: on('A'), client: client({
        sessionModels: vi.fn().mockResolvedValueOnce(has).mockReturnValueOnce(again.promise) }) })
      expect(wrapper.find('.chip [data-model-newer-mark]').exists()).toBe(true)
      expect(wrapper.find('[data-model-newer]').exists()).toBe(false)
      again.answer(has)
      await flushPromises()
      expect(wrapper.find('[data-model-newer]').exists()).toBe(true)
      wrapper.unmount()
    })

    it.each([
      ['answer', 'on another account', s => ({ ...s, resolvedCredentialId: 'B' })], ['refusal', 'on another account', s => ({ ...s, resolvedCredentialId: 'B' })],
      ['answer', 'on the same one', s => ({ ...s, phase: 'Pending' })], ['answer', 'that cleared the report', s => ({ ...s, reportedModel: null })]
    ])('ignores the %s to a switch from before a new start %s', async (kind, _, restarted) => {
      let settle
      const switchSessionModel = vi.fn(() => new Promise((resolve, reject) => {
        settle = () => kind === 'answer' ? resolve({ mode: 'live', model: 'gpt-6.2-sol' }) : reject(new Error('late'))
      }))
      const before = { ...on('A'), phase: 'Running' }
      const wrapper = await opened({ session: before, client: client({
        sessionModels: vi.fn().mockResolvedValueOnce(has).mockResolvedValueOnce(has).mockResolvedValue(lacks), switchSessionModel }) })
      await flushPromises()
      await wrapper.get('[data-model-newer]').trigger('click')
      await wrapper.setProps({ session: restarted(before) })
      await flushPromises()
      settle()
      await flushPromises()
      expect(wrapper.get('[data-model-current]').text()).toBe(restarted(before).reportedModel ? 'GPT-6.1-Sol' : 'CLI default')
      expect(wrapper.emitted('switched')).toBeUndefined()
      await wrapper.get('[data-model-switch-toggle]').trigger('click')
      expect(wrapper.find('[data-model-switch-result]').exists()).toBe(false)
      expect(wrapper.get('[data-model-switch-option="gpt-6-luna"]').element.disabled).toBe(false)
      wrapper.unmount()
    })
  })

  it.each([
    ['a viewer', older, { canSwitch: false }],
    ['a session that cannot switch', older, { switchMode: 'unsupported' }],
    ['a custom endpoint', { ...older, authMode: 'CustomEndpoint' }, {}],
    ['a session whose agent reported nothing, although an older model is set', { ...older, reportedModel: null }, {}],
    ['a pick that waits for the restart', older, { switchMode: 'restart', selected: 'gpt-6-luna' }]
  ])('is not there for %s', async (_, shownSession, overrides) => {
    const wrapper = mount(SessionModelSwitch, { props: { session: shownSession, client: client({ sessionModels: answer(overrides) }) } })
    await flushPromises()
    expect(wrapper.find('[data-model-switch]').exists()).toBe(true)
    expect(wrapper.find('[data-model-newer-mark]').exists()).toBe(false)
    expect(wrapper.html()).not.toContain('newer')
    wrapper.unmount()
  })
})

describe('a model list that cannot be read', () => {
  const down = () => Promise.reject(new Error('502'))
  const answered = catalog({ catalog: { state: 'ok', verified: true, source: 'cli', models: lists.codex.models } })
  const running = { ...session, reportedModel: 'gpt-6.1-sol', resolvedCredentialId: 'A' }

  it('keeps the button on the reported model and reads again when the report returns', async () => {
    const sessionModels = vi.fn().mockResolvedValueOnce(answered).mockImplementationOnce(down).mockResolvedValue(answered)
    const wrapper = mount(SessionModelSwitch, { props: { session: running, client: client({ sessionModels }) } })
    await flushPromises()
    await wrapper.setProps({ session: { ...running, reportedModel: null } })
    await flushPromises()
    expect(wrapper.find('[data-model-switch-toggle]').exists()).toBe(true)
    await wrapper.setProps({ session: running })
    expect(wrapper.get('[data-model-current]').text()).toBe('gpt-6.1-sol')
    expect(wrapper.find('[data-model-newer-mark]').exists()).toBe(false)
    await flushPromises()
    expect(sessionModels).toHaveBeenCalledTimes(3)
    expect(wrapper.get('[data-model-current]').text()).toBe('GPT-6.1-Sol')
    expect(wrapper.find('[data-model-newer-mark]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('gives a viewer who had to read again the model, not a picker', async () => {
    const sessionModels = vi.fn(down)
    const wrapper = await opened({ session: { ...running, resolvedCredentialId: undefined }, client: client({ sessionModels }) })
    await flushPromises()
    const dialog = wrapper.get('[data-model-switch-pop]')
    expect(dialog.text()).toBe('The model list could not be read.Try again')
    expect(dialog.attributes('aria-label')).toBe('Model list')
    expect(dialog.find('input').exists()).toBe(false)
    sessionModels.mockResolvedValue({ ...answered, canSwitch: false })
    wrapper.get('[data-model-list-retry]').element.focus()
    await wrapper.get('[data-model-list-retry]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-model-switch-pop], [data-model-switch-option], input').exists()).toBe(false)
    expect(wrapper.get('[data-model-readonly]').text()).toBe('GPT-6.1-Sol')
    expect(document.activeElement).toBe(wrapper.get('[data-model-readonly]').element)
    // Nor later, should the person be allowed to switch by then.
    sessionModels.mockResolvedValue(answered)
    await wrapper.setProps({ session: { ...running, resolvedCredentialId: undefined, phase: 'Running' } })
    expect(wrapper.find('[data-model-switch-pop]').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([['later', answered], ['from the first request', null]])('offers to try again when it fails %s', async (_, first) => {
    const sessionModels = vi.fn(down)
    if (first) sessionModels.mockResolvedValueOnce(first)
    const wrapper = await opened({ session: running, client: client({ sessionModels }) })
    await flushPromises()
    expect(wrapper.get('[data-model-current]').text()).toBe('gpt-6.1-sol')
    expect(wrapper.get('[data-model-list-failed]').text()).toContain('could not be read')
    // An id typed by hand still works where the session is known to switch.
    expect(wrapper.find('[data-model-switch-input]').exists()).toBe(!!first)
    sessionModels.mockResolvedValue(answered)
    await wrapper.get('[data-model-list-retry]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-model-list-failed]').exists()).toBe(false)
    expect(wrapper.findAll('[data-model-switch-option]')).toHaveLength(lists.codex.models.length)
    wrapper.unmount()
  })
})

describe('closing the picker', () => {
  it('gives the focus back to its button on Escape, also after a pick, and closes when Tab leaves (#800 review)', async () => {
    const wrapper = await opened({ session, client: client({ switchSessionModel: vi.fn().mockResolvedValue({ model: 'gpt-6-luna', mode: 'live' }) }) })
    const chip = wrapper.get('[data-model-switch-toggle]'), option = wrapper.get('[data-model-switch-option="gpt-6-luna"]')
    option.element.focus()
    await option.trigger('click')
    await flushPromises()
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(wrapper.find('[data-model-switch-pop]').exists()).toBe(false)
    expect(document.activeElement).toBe(chip.element)
    await chip.trigger('click')
    const outside = document.createElement('button')
    document.body.append(outside)
    wrapper.get('[data-model-switch-input]').element.focus()
    outside.focus()
    await flushPromises()
    expect(wrapper.find('[data-model-switch-pop]').exists()).toBe(false)
    outside.remove(); wrapper.unmount()
  })
  it('closes on Escape wherever the focus went, and reads the list again on every open', async () => {
    const api = client()
    const wrapper = await opened({ session, client: api })
    expect(wrapper.find('[data-model-switch-pop]').exists()).toBe(true)
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(wrapper.find('[data-model-switch-pop]').exists()).toBe(false)
    await wrapper.get('[data-model-switch-toggle]').trigger('click')
    await flushPromises()
    expect(api.sessionModels).toHaveBeenCalledTimes(3)
    wrapper.unmount()
  })
})

describe('live thinking effort', () => {
  function account() {
    const view = catalog()
    view.canSwitchEffort = true
    view.catalog.models[0].capabilities = { reasoningEfforts: ['low', 'high', 'max', 'persistent'] }
    return client({ sessionModels: vi.fn().mockResolvedValue(view),
      switchSessionModel: vi.fn().mockResolvedValue({ mode: 'live', model: session.modelName, effort: 'high' }) })
  }

  it.each([['Claude', 'opus'], ['Codex', 'gpt-6-sol']])('names the model saved from the %s default', async (agent, id) => {
    const model = { id, resolvedId: id, capabilities: { reasoningEfforts: ['low', 'high'] } }
    const models = agent === 'Claude'
      ? [{ ...model, id: 'default', isDefault: true }, model] : [{ ...model, isDefault: true }]
    const view = catalog({ canSwitchEffort: true, selected: null })
    view.catalog.models = models
    const api = client({ sessionModels: vi.fn().mockResolvedValue(view),
      switchSessionModel: vi.fn().mockResolvedValue({ mode: 'live', model: id, effort: 'high' }) })
    const wrapper = await opened({ session: { ...session, modelName: null, agent }, client: api, effort: 'low' })
    expect(wrapper.text()).toContain('also saves ' + id)
    await wrapper.get('[data-model-effort]').setValue('high')
    await flushPromises()
    expect(api.switchSessionModel).toHaveBeenCalledWith('s1', id, 'high')
    wrapper.unmount()
  })

  it('only shows a level confirmed by the current terminal', async () => {
    const api = account()
    const wrapper = await opened({ session, client: api, effort: 'low' })
    const select = wrapper.get('[data-model-effort]')
    expect(select.element.value).toBe('low')
    expect(select.text()).not.toContain('persistent')
    await select.setValue('high')
    await flushPromises()
    expect(api.switchSessionModel).toHaveBeenCalledWith('s1', session.modelName, 'high')
    await wrapper.setProps({ effort: 'max' })
    expect(select.element.value).toBe('max')
    await wrapper.setProps({ effort: null })
    expect(select.element.value).toBe('')
    await wrapper.setProps({ busy: 'turn_running' })
    expect(select.element.disabled).toBe(true)
    wrapper.unmount()
  })

  it('hides the control for old images and unsupported agents', async () => {
    const wrapper = await opened({ session, client: account() })
    expect(wrapper.find('[data-model-effort]').exists()).toBe(false)
    await wrapper.setProps({ effort: 'high', session: { ...session, agent: 'Cursor' } })
    expect(wrapper.find('[data-model-effort]').exists()).toBe(false)
    wrapper.unmount()
  })
})
