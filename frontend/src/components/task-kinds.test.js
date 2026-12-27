// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import TaskKinds from './TaskKinds.vue'

const kinds = [{ key: 'browser', name: 'Browser work', info: 'Sign in', blocked: 'Switched off.' }, { key: 'code', name: 'Code', info: 'Work in a repository', blocked: '' }]
afterEach(() => vi.unstubAllGlobals())

describe('kinds of work', () => {
  it('says on a phone too why a kind cannot be chosen', () => {
    const wrapper = mount(TaskKinds, { props: { kinds, modelValue: 'code', compact: true } })
    expect(wrapper.findAll('[data-kind-note]').map(n => n.text())).toEqual(['Work in a repository', 'Browser work: Switched off.'])
    expect(wrapper.get('[data-kind="browser"]').attributes('disabled')).toBeDefined()
  })
  it('keeps the reasons on the cards of a wide page', async () => {
    const wrapper = mount(TaskKinds, { props: { kinds, modelValue: 'browser' } })
    expect(wrapper.get('[data-kind="browser"]').text()).toContain('Switched off.')
    expect(wrapper.find('[data-kind-note]').exists()).toBe(false)
    await wrapper.get('[data-kind="code"]').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([['code']])
  })
})
