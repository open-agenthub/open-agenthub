// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import SessionMenu from './SessionMenu.vue'

// The ⋯ menu holds phone-only items (hidden on a desktop by CSS) next to items for everyone, and a
// Viewer's menu can be details only. Entry, the arrow keys and Tab must use what is rendered (#655
// council, B1). Hidden items are inline display:none here: scoped styles are not loaded in tests.
const owner = `
  <div class="menu-info">details</div>
  <button class="narrow-only" style="display:none" data-phone>Pause</button>
  <button data-first>Files</button>
  <button disabled>Messages</button>
  <button data-last>Edit</button>
  <button class="narrow-only" style="display:none" data-phone>Share</button>`
const viewer = '<div class="menu-info">details only</div>'

let wrapper
afterEach(() => wrapper?.unmount())
const make = slot => { wrapper = mount(SessionMenu, { slots: { default: slot }, attachTo: document.body }); return wrapper }
const key = (el, key, shiftKey = false) => el.trigger('keydown', { key, shiftKey })
async function openMenu(w) { await w.get('[data-session-menu-toggle]').trigger('click'); await nextTick(); await nextTick() }

describe('session menu keyboard (B1)', () => {
  it('leaves Escape to its surroundings while it is closed, and keeps it while open', async () => {
    const heard = []
    const listen = event => { if (event.key === 'Escape') heard.push(true) }
    document.body.addEventListener('keydown', listen)
    const w = make(owner)
    const toggle = w.get('[data-session-menu-toggle]')
    await key(toggle, 'Escape')
    expect(heard).toHaveLength(1)
    await openMenu(w)
    await key(w.get('[data-first]'), 'Escape')
    expect(heard).toHaveLength(1)
    expect(toggle.attributes('aria-expanded')).toBe('false')
    document.body.removeEventListener('keydown', listen)
  })

  it('enters on the first rendered item and wraps arrows and Tab over rendered, enabled items only', async () => {
    const w = make(owner)
    await openMenu(w)
    expect(document.activeElement.hasAttribute('data-first')).toBe(true)
    await key(w.get('[data-first]'), 'ArrowUp')
    expect(document.activeElement.hasAttribute('data-last')).toBe(true)
    await key(w.get('[data-last]'), 'ArrowDown')
    expect(document.activeElement.hasAttribute('data-first')).toBe(true)
    await key(w.get('[data-first]'), 'Tab', true)
    expect(document.activeElement.hasAttribute('data-last')).toBe(true)
    await key(w.get('[data-last]'), 'Tab')
    expect(document.activeElement.hasAttribute('data-first')).toBe(true)
  })

  it('reaches the phone items when they are rendered', async () => {
    const w = make(owner.replaceAll(' style="display:none"', ''))
    await openMenu(w)
    expect(document.activeElement.textContent).toBe('Pause')
    await key(w.get('[data-phone]'), 'ArrowUp')
    expect(document.activeElement.textContent).toBe('Share')
  })

  it('focuses the labelled panel when it holds details only, keeps Tab in it, and returns focus on Escape', async () => {
    const w = make(viewer)
    await openMenu(w)
    const panel = w.get('[data-session-menu-panel]')
    expect(document.activeElement).toBe(panel.element)
    expect(panel.attributes('aria-label')).toBe('Session details and actions')
    await key(panel, 'Tab')
    expect(document.activeElement).toBe(panel.element)
    await key(panel, 'Escape')
    expect(w.get('[data-session-menu-toggle]').attributes('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(w.get('[data-session-menu-toggle]').element)
  })

  it('lets the arrow keys scroll an opened task and Escape return to the menu button (#728)', async () => {
    const w = make('<div class="menu-info"><p tabindex="0" role="region" aria-label="Task, full text" data-menu-scrolls data-task>long</p></div><button data-first>Edit</button>')
    await openMenu(w)
    const task = w.get('[data-task]')
    task.element.focus()
    const down = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    task.element.dispatchEvent(down)
    // Not taken by the menu: the browser scrolls the focused region.
    expect(down.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(task.element)
    await key(task, 'Escape')
    expect(document.activeElement.hasAttribute('data-session-menu-toggle')).toBe(true)
  })
})
