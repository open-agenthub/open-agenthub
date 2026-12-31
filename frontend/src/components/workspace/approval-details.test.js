// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { parseActivityFrame } from '../../lib/agent-activity.js'
import ApprovalDetails from './ApprovalDetails.vue'
import CliMenuNotice from './CliMenuNotice.vue'

const menu = { kind: 'choice', title: 'Do you want to proceed?', options: [{ number: 1, label: 'Yes', selected: true }, { number: 2, label: 'No' }],
  approval: { tool: 'Bash', description: 'List files', detail: 'ls <b>\nls', reason: { source: 'hook', text: 'Look first.' } } }

describe('the approval card of a CLI permission dialog (#835)', () => {
  it('shows what is asked, why, and the choices', async () => {
    const wrapper = mount(CliMenuNotice, { props: { menu, canAnswer: true, autoApprove: true } })
    expect(wrapper.text()).toContain('The agent needs your approval')
    expect(wrapper.get('[data-approval-tool]').text()).toBe('Bash')
    expect(wrapper.get('[data-approval-command]').element.textContent).toBe('ls <b>\nls')
    expect(wrapper.get('[data-approval-command]').attributes('tabindex')).toBe('0')
    expect(wrapper.get('[data-approval-reason]').text()).toBe("A hook in this session's agent settings asks for confirmation: “Look first.” Auto-approve does not answer for it.")
    // Only the heading is announced, not the command.
    expect(wrapper.get('[role="status"]').text()).toBe('The agent needs your approval')
    await wrapper.get('[data-cli-option="2"]').trigger('click')
    expect(wrapper.emitted('choose')).toEqual([[2]])
    await wrapper.setProps({ autoApprove: false })
    expect(wrapper.get('[data-approval-reason]').text()).not.toContain('Auto-approve')
  })

  it('says when only the end of a request is visible, with every answer still there', async () => {
    const cut = { ...menu, approval: { excerpt: 'echo 60', hidden: 50, cut: true, reason: null } }
    const wrapper = mount(CliMenuNotice, { props: { menu: cut, canAnswer: true } })
    expect(wrapper.get('[data-approval-incomplete]').text()).toBe('In the agent terminal, 50 more lines above. Read all of it (Page Up) before you allow it.')
    expect(wrapper.findAll('[data-cli-option]').length).toBe(2)
    expect(wrapper.find('[data-cli-cancel]').exists() && wrapper.find('[data-cli-open-terminal]').exists()).toBe(true)
    await wrapper.get('[data-cli-page-up]').trigger('click')
    expect(wrapper.emitted('page')).toEqual([['up']])
    // Somebody who may only watch has nothing to allow.
    const watched = mount(CliMenuNotice, { props: { menu: cut, canAnswer: false, readonly: true } })
    expect(watched.find('[data-approval-incomplete]').exists()).toBe(false)
    expect(watched.get('[data-approval-source]').text()).toBe('In the agent terminal, 50 more lines above:')
  })

  it('can be refused while the dialog is scrolled up', async () => {
    const scrolled = { kind: 'scrolled', title: '', options: [], text: 'echo 1' }
    const wrapper = mount(CliMenuNotice, { props: { menu: scrolled, canAnswer: true } })
    expect(wrapper.get('[data-approval-command]').text()).toBe('echo 1')
    await wrapper.get('[data-cli-page-down]').trigger('click')
    expect(wrapper.emitted('page')).toEqual([['down']])
    await wrapper.get('[data-cli-back]').trigger('click')
    await wrapper.get('[data-cli-cancel]').trigger('click')
    expect(wrapper.emitted()).toMatchObject({ back: [[]], cancel: [[]] })
    expect(mount(CliMenuNotice, { props: { menu: scrolled, canAnswer: false, readonly: true } }).findAll('[data-cli-back], [data-cli-page-up], [data-cli-page-down], [data-cli-cancel]').length).toBe(0)
  })

  it('shows every value of a call, each in its own box', () => {
    const approval = { tool: 'mcp__web__request', description: '', detail: 'https://example.com/items/1', complete: true,
      more: [{ name: 'method', value: 'DELETE' }, { name: 'body', value: '{\n  "a": 1\n}' }] }
    const wrapper = mount(ApprovalDetails, { props: { approval } })
    expect(wrapper.findAll('[data-approval-value]').map(entry => [entry.get('p').text(), entry.get('pre').element.textContent]))
      .toEqual([['method', 'DELETE'], ['body', '{\n  "a": 1\n}']])
    expect(wrapper.get('[data-approval-more]').text()).toBe('2 more values below')
    expect(wrapper.find('[data-approval-partial]').exists()).toBe(false)
    // A pod from an older image sends the main value only and does not say so.
    const old = mount(ApprovalDetails, { props: { approval: { tool: 'WebFetch', description: '', detail: 'https://example.com' } } })
    expect(old.get('[data-approval-partial]').text()).toContain('may be only part of the request')
    // Shortened by the runtime, that is the note.
    const long = mount(ApprovalDetails, { props: { approval: { tool: 'Bash', detail: 'x', truncated: true } } })
    expect(long.text()).toContain('Shortened.')
    expect(long.find('[data-approval-partial]').exists()).toBe(false)
  })

  it('labels a value without a name', () => {
    const wrapper = mount(ApprovalDetails, { props: { approval: { tool: 'T', detail: 'x', complete: true, more: [{ name: '', value: 'y' }] } } })
    expect(wrapper.get('[data-approval-value]').text()).toBe('(no name)y')
  })

  it('writes out characters that are not seen', () => {
    const wrapper = mount(ApprovalDetails, { props: { approval: { tool: 'Bash', description: 'a\u200b', detail: 'ls a\u202eb', complete: true, more: [{ name: 'n\u2066', value: 'v\u00a0' }] } } })
    expect(wrapper.text()).not.toMatch(/[\u200b\u202e\u2066\u00a0]/)
    expect(wrapper.get('[data-approval-command]').text()).toBe('ls a<U+202E>b')
  })

  it('names the key for a request that Codex cut, and offers no Page Up', () => {
    const wrapper = mount(CliMenuNotice, { props: { menu: { ...menu, approval: { excerpt: 'echo 1', hidden: 0, cut: true, below: true, reason: null } }, canAnswer: true } })
    expect(wrapper.get('[data-approval-incomplete]').text()).toContain('Ctrl+A')
    expect(wrapper.find('[data-cli-page-up]').exists()).toBe(false)
  })

  it('takes only text from the activity frame', () => {
    const frame = extra => parseActivityFrame(JSON.stringify({ type: 'agenthub', subtype: 'activity', state: 'waiting', source: 'hooks', reason: 'approval', ...extra }))
    expect(frame({ approval: { tool: 'Bash', description: 1, detail: 'ls', more: true } }).approval).toEqual({ tool: 'Bash', description: '', detail: 'ls' })
    expect(frame({ approval: { tool: 'T', detail: '', complete: true, more: [{ name: 'a', value: 'b', c: 1 }, { name: '', value: 'c' }] } }).approval)
      .toEqual({ tool: 'T', description: '', detail: '', more: [{ name: 'a', value: 'b' }, { name: '', value: 'c' }], complete: true })
    // Something is left out here, so it is not all of the call.
    for (const entry of [{ name: 'x', value: 1 }, { value: 'x' }, null])
      expect(frame({ approval: { tool: 'T', detail: '', complete: true, more: [{ name: 'a', value: 'b' }, entry] } }).approval).toEqual({ tool: 'T', description: '', detail: '', more: [{ name: 'a', value: 'b' }] })
    expect(frame({ approval: { tool: 'T', complete: true, truncated: true } }).approval).not.toHaveProperty('complete')
    expect(frame({ approval: { detail: 'ls' } })).not.toHaveProperty('approval')
    expect(frame({ reason: 'answer', approval: { tool: 'Bash' } })).not.toHaveProperty('approval')
    expect(frame({ approvals: [{ id: 'a', tool: 'Bash', detail: 'ls' }, { tool: 'Bash' }, null] }).approvals).toEqual([{ id: 'a', tool: 'Bash', description: '', detail: 'ls' }])
  })
})
