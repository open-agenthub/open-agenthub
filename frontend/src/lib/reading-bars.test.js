import { beforeEach, describe, expect, it } from 'vitest'
import { readingBars } from './reading-bars.js'

let bars, el
const to = (scrollTop, more = {}) => { Object.assign(el, { scrollTop }, more); return bars.scrolled(el) }
beforeEach(() => { bars = readingBars(); el = { scrollHeight: 5000, clientHeight: 600, scrollTop: 1000, clientWidth: 390 }; bars.scrolled(el) })

describe('bars while reading', () => {
  it('go when reading on and come back on the way up', () => {
    expect([to(1010), to(1030), to(1020), to(1000)]).toEqual([null, 'hide', null, 'show'])
  })
  it('come back at the end', () => {
    expect(to(4380)).toBe('show')
  })
  it('stay when hiding them would by itself reach the end', () => {
    expect([to(4000), to(4100)]).toEqual(['hide', null])
  })
  it('do not take earlier messages that were loaded above for reading on', () => {
    expect(to(3000, { scrollHeight: 7000 })).toBe(null)
  })
  it('go while the answer is still growing', () => {
    expect(to(1100, { scrollHeight: 5040 })).toBe('hide')
  })
  it('do not take a turned phone for scrolling', () => {
    expect([to(700, { clientWidth: 844, scrollHeight: 3000 }), to(690), to(730)]).toEqual([null, null, 'hide'])
  })
  it('do not count the first position as a movement', () => {
    bars.reset()
    expect(to(3000)).toBe(null)
  })
})
