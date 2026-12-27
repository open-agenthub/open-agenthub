// @vitest-environment happy-dom
// On a phone the picker is fixed to the bottom of the screen. The rule for "opens upwards" was more
// specific than the phone's, so `bottom: calc(100% + 6px)` won and, on a fixed element, put the whole
// picker above the screen. happy-dom lays nothing out, so this pins the cascade that decides it;
// tests/ModelSwitchProof/phone-picker.mjs measures the box in Chromium.
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'

const source = readFileSync('src/components/workspace/SessionModelSwitch.vue', 'utf8')
const css = /<style scoped>([\s\S]*)<\/style>/.exec(source)[1]
function styleOf(placement, width) {
  window.happyDOM.setViewport({ width, height: 844 })
  document.head.innerHTML = `<style>${css}</style>`
  document.body.innerHTML = `<div class="pop ${placement}"></div>`
  return getComputedStyle(document.querySelector('.pop'))
}
afterEach(() => { document.head.innerHTML = ''; document.body.innerHTML = '' })

describe('model picker on a phone', () => {
  it.each(['up', 'down'])('sits at the bottom of the screen when it opens %s', placement => {
    const style = styleOf(placement, 390)
    expect(style.position).toBe('fixed')
    expect(style.bottom).toBe('12px')
    expect(style.left).toBe('16px')
    expect(style.right).toBe('16px')
  })
  it('stays in the flow of the ⋯ menu, and above its button on a wide window', () => {
    expect(styleOf('inline', 390).position).toBe('static')
    expect(styleOf('up', 1440).position).toBe('absolute')
  })
})
