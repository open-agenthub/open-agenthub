// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import SessionList from './SessionList.vue'
import source from './SessionList.vue?raw'

// DOM tests cannot measure overlap. Check that idle actions leave the flex layout, then measure the rendered boxes in SidebarRowProof.
const css = source.match(/<style scoped>([\s\S]*?)<\/style>/)[1]

const owner = { phase: 'Running', mode: 'Interactive', agent: 'Codex', accessRole: 'Owner', outdatedImage: true, canResume: true }
const sessions = [
  { ...owner, id: 'a', title: 'Active session' },
  { ...owner, id: 'b', title: 'A very long session title that has to keep the row width for itself', failureReason: 'Clone failed' }
]

let style
afterEach(() => { style?.remove(); document.body.innerHTML = '' })

function render() {
  style = document.createElement('style')
  style.textContent = css
  document.head.append(style)
  return mount(SessionList, { props: { sessions, active: 'a' }, attachTo: document.body })
}

describe('session list row layout', () => {
  it('keeps the full width on every row, the selected one too, until its controls show', () => {
    const wrapper = render()
    const rows = wrapper.findAll('li')
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      const actions = getComputedStyle(row.get('.acts').element)
      expect(actions.position).toBe('absolute')
      expect(getComputedStyle(row.get('.touch').element).display).toBe('none')
      expect(row.get('.more button').attributes('aria-label')).toContain('More session actions')
      expect(getComputedStyle(row.element).position).toBe('relative')
      expect(getComputedStyle(row.get('.info').element).flexGrow).toBe('1')
    }
    wrapper.unmount()
  })

  it('routes each menu action to its own session without selecting the row', async () => {
    const wrapper = render()
    const menu = wrapper.findAll('.more')[1]
    const trigger = menu.get('button')
    const actions = ['organize', 'duplicate', 'edit', 'share', 'remove']
    expect(menu.findAll('[data-menu-closes]')).toHaveLength(actions.length)
    for (const [index, action] of actions.entries()) {
      await trigger.trigger('click')
      await menu.findAll('[data-menu-closes]')[index].trigger('click')
      expect(wrapper.emitted(action)).toEqual([['b']])
      expect(trigger.attributes('aria-expanded')).toBe('false')
    }
    expect(wrapper.emitted('select')).toBeUndefined()
    wrapper.unmount()
  })

  it('puts status, mode and agent on the second line, and the mode also beside a problem (#872)', () => {
    const rows = [
      { ...owner, id: 'a', title: 'A' }, { ...owner, id: 'b', title: 'B', phase: 'Scheduled', mode: 'Scheduled' },
      { ...owner, id: 'c', title: 'C', mode: 'Autonomous', failureReason: 'Clone failed' },
      { ...owner, id: 'd', title: 'D', accessRole: 'Viewer', sharedBy: 'bob' }
    ]
    const wrapper = mount(SessionList, { props: { sessions: rows } })
    expect(wrapper.findAll('.meta').map(line => line.text())).toEqual([
      'Running · Interactive · Codex', 'No upcoming run · Routine', 'On its own', 'Viewer · Running · Interactive · Codex · by bob'])
    // The button is what a screen reader stops at; its description names the mode too.
    expect(wrapper.findAll('[data-session-pick]')[1].attributes('title')).toContain('Routine · Codex')
    wrapper.unmount()
  })

  it('lets clicks through actions while they are hidden', () => {
    const wrapper = render()
    const hidden = getComputedStyle(wrapper.findAll('li')[1].get('.acts').element)
    expect(hidden.opacity).toBe('0')
    expect(hidden.pointerEvents).toBe('none')
    wrapper.unmount()
  })

  // happy-dom matches no (hover: none) query, so the touch block's rules are applied on their own,
  // as a touch screen would apply them on top of the base rules.
  it('on touch, puts the selected row\'s actions under its title instead of over it (#675)', () => {
    const touch = css.match(/@media \(hover: none\), \(max-width: 760px\) \{([\s\S]*?)\n\}/)[1]
    const wrapper = render()
    const extra = document.createElement('style')
    extra.textContent = touch
    document.head.append(extra)
    const [selected, other] = wrapper.findAll('li')
    const actions = getComputedStyle(selected.get('.acts').element)
    expect(getComputedStyle(selected.get('.more').element).display).toBe('none')
    expect(getComputedStyle(selected.get('.touch').element).display).toBe('flex')
    expect(actions.flexWrap).toBe('wrap')
    expect(actions.opacity).toBe('1')
    expect(actions.position).toBe('static')
    expect(getComputedStyle(selected.element).flexWrap).toBe('wrap')
    expect(getComputedStyle(other.get('.acts').element).display).toBe('none')
    expect(getComputedStyle(selected.get('.act').element).width).toBe('44px')
    wrapper.unmount(); extra.remove()
  })

  it('gives every row a keyboard stop and every action a spoken name', () => {
    const wrapper = render()
    const picks = wrapper.findAll('[data-session-pick]')
    expect(picks.map(p => p.element.tagName)).toEqual(['BUTTON', 'BUTTON'])
    expect(picks.map(p => p.attributes('aria-current') ?? null)).toEqual(['true', null])
    for (const button of wrapper.findAll('.acts button')) expect(button.attributes('aria-label')).toBeTruthy()
    // Delete is a bin, not a ✕ that reads as "close".
    expect(wrapper.find('[aria-label="Delete session"] [data-session-icon="delete"]').exists()).toBe(true)
    wrapper.unmount()
  })
})
