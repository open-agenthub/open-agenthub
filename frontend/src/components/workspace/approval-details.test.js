// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { parseActivityFrame } from '../../lib/agent-activity.js'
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

  it('takes only text from the activity frame', () => {
    const frame = extra => parseActivityFrame(JSON.stringify({ type: 'agenthub', subtype: 'activity', state: 'waiting', source: 'hooks', reason: 'approval', ...extra }))
    expect(frame({ approval: { tool: 'Bash', description: 1, detail: 'ls', more: true } }).approval).toEqual({ tool: 'Bash', description: '', detail: 'ls' })
    expect(frame({ approval: { detail: 'ls' } })).not.toHaveProperty('approval')
    expect(frame({ reason: 'answer', approval: { tool: 'Bash' } })).not.toHaveProperty('approval')
    expect(frame({ approvals: [{ id: 'a', tool: 'Bash', detail: 'ls' }, { tool: 'Bash' }, null] }).approvals).toEqual([{ id: 'a', tool: 'Bash', description: '', detail: 'ls' }])
  })
})
