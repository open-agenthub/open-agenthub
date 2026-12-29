import { afterEach, describe, expect, it, vi } from 'vitest'
import { onShownAgain } from './shown-again.js'

describe('onShownAgain', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('calls once per return from hidden, not for other sizes', () => {
    let resized
    const disconnect = vi.fn()
    vi.stubGlobal('ResizeObserver', class { constructor(run) { resized = run } observe() {} disconnect() { disconnect() } })
    const element = { clientHeight: 600 }, shown = vi.fn()
    const stop = onShownAgain(element, shown)
    const size = height => { element.clientHeight = height; resized() }
    size(600); size(400)
    expect(shown).not.toHaveBeenCalled()
    size(0); size(600); size(500)
    expect(shown).toHaveBeenCalledTimes(1)
    size(0); size(300)
    expect(shown).toHaveBeenCalledTimes(2)
    stop()
    expect(disconnect).toHaveBeenCalled()
  })
})
