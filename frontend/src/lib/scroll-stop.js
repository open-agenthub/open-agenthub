// v-scroll-stop: a text that is longer than its box gets a tab stop, so that the arrow keys can read it
// to the end; one that fits gets none. Chromium and Firefox make such a box focusable by themselves,
// Safari does not. Rejected: tabindex on every text, one more stop per question that does nothing.
const update = el => {
  if (el.scrollHeight > el.clientHeight + 1) el.tabIndex = 0
  // Not under somebody who is reading it: a box that grew with the window would drop the focus.
  else if (el !== document.activeElement) el.removeAttribute('tabindex')
}
const observers = new WeakMap()
// Once the reader has left, a stop that is no longer needed goes; nothing else may render for a long time.
const left = event => update(event.currentTarget)
export const vScrollStop = {
  mounted(el) {
    update(el)
    el.addEventListener('blur', left)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => update(el))
    observer.observe(el)
    observers.set(el, observer)
  },
  updated: update,
  beforeUnmount(el) {
    el.removeEventListener('blur', left)
    observers.get(el)?.disconnect()
  }
}
