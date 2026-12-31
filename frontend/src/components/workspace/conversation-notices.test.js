// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
vi.mock('../../lib/mermaid.js', () => ({ renderMermaidBlocks: vi.fn() }))
import ConversationTimeline from './ConversationTimeline.vue'
import { toTranscriptItems } from '../../lib/transcript.js'
import { agentSteps } from '../../lib/work-steps.js'
import { sentEntry, stillPending } from '../../lib/pending-messages.js'

const at = '2026-12-31T17:40:00Z'
const task = (state, name, body = 'Task: b1') => ({ role: 'note', text: `Background task ${state}: ${name}`, at, notice: { kind: 'task', state, body } })
const show = entries => {
  const items = toTranscriptItems({ source: 'native', entries })
  return { items, wrapper: mount(ConversationTimeline, { props: { items }, attachTo: document.body }) }
}

describe('what Claude Code writes into the conversation itself (#1000)', () => {
  it('shows a task as one line that says how it ended, with the rest folded', () => {
    const { wrapper } = show([{ role: 'user', text: 'Go' }, task('failed', 'Run the checks (exit code 3)', 'Broken\nTask: b1')])
    const notice = wrapper.get('[data-notice="task"]')
    expect(notice.get('summary').text()).toContain('Background task failed: Run the checks (exit code 3)')
    expect(notice.get('svg').attributes('aria-hidden')).toBe('true')
    expect(notice.element.open).toBe(false)
    expect(notice.get('pre').text()).toBe('Broken\nTask: b1')
    expect(wrapper.findAll('[data-workspace-role="user"]')).toHaveLength(1)
    wrapper.unmount()
  })

  it('keeps hostile text as text', () => {
    const { wrapper } = show([task('finished', '<img src=x onerror=alert(1)>', '<script>alert(1)</script> [x](javascript:alert(1))')])
    expect(wrapper.find('img, script, a').exists()).toBe(false)
    expect(wrapper.get('[data-notice] pre').text()).toBe('<script>alert(1)</script> [x](javascript:alert(1))')
    wrapper.unmount()
  })

  it('gathers tasks that directly follow each other, and names every outcome', () => {
    const { wrapper } = show([task('finished', 'A'), task('finished', 'B'), task('failed', 'C'), task('stopped', 'D'),
      { role: 'assistant', text: 'One failed.' }, task('finished', 'E')])
    const group = wrapper.get('[data-task-group]')
    expect(group.get('summary').text()).toBe('4 background tasks: 2 finished, 1 failed, 1 stopped')
    expect(group.findAll('[data-notice="task"]')).toHaveLength(4)
    expect(group.get('summary').find('[data-notice-mark="failed"]').exists()).toBe(true)
    // The answer in between keeps the last one on its own.
    expect(wrapper.findAll('[data-notice="task"]')).toHaveLength(5)
    expect(wrapper.findAll('[data-task-group]')).toHaveLength(1)
    wrapper.unmount()
  })

  it('puts the output under its command and shows a command without output as a plain line', () => {
    const command = text => ({ role: 'note', text, at, notice: { kind: 'command' } })
    const output = body => ({ role: 'note', text: `Command output: ${body || 'none'}`, at, notice: { kind: 'output', ...(body ? { body } : {}) } })
    const { wrapper } = show([command('Command: /context'), output('Context usage\n10k'), command('Shell: true'), output('')])
    const notes = wrapper.findAll('[data-conversation-note]')
    expect(notes).toHaveLength(2)
    expect(notes[0].get('summary').text()).toContain('Command: /context')
    expect(notes[0].get('pre').text()).toBe('Context usage\n10k')
    expect(notes[1].element.tagName).toBe('P')
    expect(notes[1].text()).toContain('Shell: true')
    wrapper.unmount()
  })

  it('folds the summary of a compaction behind a boundary', () => {
    const { wrapper } = show([{ role: 'note', text: 'Earlier conversation was summarised', at, notice: { kind: 'compaction', body: 'This session is being continued' } }])
    const notice = wrapper.get('[data-notice="compaction"]')
    expect(notice.classes()).toContain('compaction')
    expect(notice.element.open).toBe(false)
    wrapper.unmount()
  })

  it('does not count them as the person writing', () => {
    const list = [{ role: 'tool', tool: 'TodoWrite', text: JSON.stringify({ todos: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'pending' }] }) },
      { role: 'result', text: 'Todos have been modified successfully' }]
    const before = agentSteps(toTranscriptItems({ source: 'native', entries: list }))
    expect(before).toMatchObject({ done: 1, total: 2 })
    expect(agentSteps(toTranscriptItems({ source: 'native', entries: [...list, task('finished', 'A')] }))).toEqual(before)
    const sent = [sentEntry('1', 'Background task finished: A', [])]
    expect(stillPending(sent, toTranscriptItems({ source: 'native', entries: [task('finished', 'A')] }))).toHaveLength(1)
  })

  it('finds text in a folded note and opens it', async () => {
    const { wrapper } = show([task('finished', 'A'), task('failed', 'B', 'needle in here')])
    await wrapper.vm.openFind()
    await wrapper.get('[data-find-input]').setValue('needle')
    await vi.waitFor(() => expect(wrapper.get('[data-find-count]').text()).toBe('1 of 1'))
    await vi.waitFor(() => expect(wrapper.get('[data-task-group]').element.open).toBe(true))
    expect(wrapper.findAll('[data-notice="task"]')[1].element.open).toBe(true)
    wrapper.unmount()
  })

  it('counts text inside a command once, and leaves out an end recorded twice', async () => {
    const { wrapper } = show([{ role: 'note', text: 'Command: /find needle', notice: { kind: 'command' } }, { role: 'note', text: 'Command output: needle', notice: { kind: 'output', body: 'one needle' } },
      task('finished', 'A'), { ...task('finished', 'A'), notice: { kind: 'task', state: 'finished', body: 'x', repeated: true } }])
    expect(wrapper.findAll('[data-notice="task"]')).toHaveLength(1)
    expect(wrapper.find('[data-task-group]').exists()).toBe(false)
    await wrapper.vm.openFind()
    await wrapper.get('[data-find-input]').setValue('needle')
    await vi.waitFor(() => expect(wrapper.get('[data-find-count]').text()).toBe('2 of 2'))
    wrapper.unmount()
  })

  it('reads the short line of an older page without details', () => {
    const { wrapper } = show([{ role: 'note', text: 'Model switched to Sonnet 5.5', at }])
    expect(wrapper.get('[data-conversation-note]').element.tagName).toBe('P')
    wrapper.unmount()
  })
})
