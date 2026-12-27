// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { trapKeydown } from './focus-trap.js'
import { keyboardInset, keyboardWatcher } from './viewport-keyboard.js'

function panel() {
  document.body.innerHTML = '<div id="p"><button id="a">A</button><input id="b"><button id="c" disabled>C</button><button id="d">D</button></div><button id="out">out</button>'
  return document.getElementById('p')
}
const key = (key, shiftKey = false) => ({ key, shiftKey, preventDefault: vi.fn(), stopPropagation: vi.fn() })

describe('popover focus trap', () => {
  it('wraps Tab and Shift+Tab inside the popover, skipping disabled controls', () => {
    const p = panel()
    document.getElementById('d').focus()
    const tab = key('Tab')
    expect(trapKeydown(tab, p, () => {})).toBe(true)
    expect(tab.preventDefault).toHaveBeenCalled()
    expect(document.activeElement.id).toBe('a')
    expect(trapKeydown(key('Tab', true), p, () => {})).toBe(true)
    expect(document.activeElement.id).toBe('d')
    document.getElementById('b').focus()
    expect(trapKeydown(key('Tab'), p, () => {})).toBe(false)
  })

  it('ignores controls that are not rendered, so Shift+Tab from the first visible one wraps (B1)', () => {
    document.body.innerHTML = '<div id="p"><button id="hidden" style="display:none">phone only</button><span style="display:none"><button id="nested">x</button></span><button id="a">A</button><button id="z">Z</button></div>'
    const p = document.getElementById('p')
    document.getElementById('a').focus()
    expect(trapKeydown(key('Tab', true), p, () => {})).toBe(true)
    expect(document.activeElement.id).toBe('z')
    expect(trapKeydown(key('Tab'), p, () => {})).toBe(true)
    expect(document.activeElement.id).toBe('a')
  })

  it('keeps focus on a panel that has nothing focusable instead of letting Tab out', () => {
    document.body.innerHTML = '<div id="p" tabindex="-1"><p>details only</p></div><button id="out">out</button>'
    const p = document.getElementById('p')
    p.focus()
    const tab = key('Tab')
    expect(trapKeydown(tab, p, () => {})).toBe(true)
    expect(tab.preventDefault).toHaveBeenCalled()
    expect(document.activeElement).toBe(p)
  })

  it('closes on Escape', () => {
    const close = vi.fn()
    const esc = key('Escape')
    expect(trapKeydown(esc, panel(), close)).toBe(true)
    expect(close).toHaveBeenCalled()
    expect(esc.stopPropagation).toHaveBeenCalled()
  })
})

describe('open keyboard', () => {
  const field = { matches: () => true }, win = (innerHeight, more = {}) => ({ innerWidth: 390, innerHeight, visualViewport: { height: innerHeight }, document: { activeElement: field }, ...more })
  it('is seen whether it shrinks the page or lies over it', () => {
    const page = keyboardWatcher(), over = keyboardWatcher()
    expect([page(win(844)), page(win(500)), page(win(844))]).toEqual([false, true, false])
    expect([over(win(844)), over(win(844, { visualViewport: { height: 500 } }))]).toEqual([false, true])
  })
  it('is not a browser bar, a turned phone or a small window without a field', () => {
    const open = keyboardWatcher()
    expect([open(win(844)), open(win(760)), open(win(390, { innerWidth: 844 }))]).toEqual([false, false, false])
    const small = keyboardWatcher(); small(win(844))
    expect(small(win(500, { document: { activeElement: null } }))).toBe(false)
  })
})

describe('keyboard inset', () => {
  it('is what the visual viewport leaves uncovered at the bottom, never negative', () => {
    expect(keyboardInset({ innerHeight: 800, visualViewport: { height: 480, offsetTop: 0 } })).toBe(320)
    expect(keyboardInset({ innerHeight: 800, visualViewport: { height: 480, offsetTop: 20 } })).toBe(300)
    expect(keyboardInset({ innerHeight: 800, visualViewport: { height: 900, offsetTop: 0 } })).toBe(0)
    expect(keyboardInset({ innerHeight: 800 })).toBe(0)
  })
})
