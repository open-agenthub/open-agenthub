// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { vScrollStop } from './scroll-stop.js'

const sized = (el, scrollHeight) => { for (const [key, value] of Object.entries({ scrollHeight, clientHeight: 100 })) Object.defineProperty(el, key, { value, configurable: true }) }

describe('v-scroll-stop', () => {
  it('gives a tab stop to a text longer than its box only, and leaves it to whoever reads it', async () => {
    const wrapper = mount({ directives: { scrollStop: vScrollStop }, props: { text: String }, template: '<div v-scroll-stop>{{ text }}</div>' }, { props: { text: 'a' }, attachTo: document.body })
    const el = wrapper.element
    expect(el.hasAttribute('tabindex')).toBe(false)
    sized(el, 300)
    await wrapper.setProps({ text: 'long' })
    expect(el.getAttribute('tabindex')).toBe('0')
    el.focus()
    sized(el, 100)
    await wrapper.setProps({ text: 'b' })
    expect(document.activeElement).toBe(el)
    expect(el.getAttribute('tabindex')).toBe('0')
    el.blur()
    expect(el.hasAttribute('tabindex')).toBe(false)
    wrapper.unmount()
  })
})
