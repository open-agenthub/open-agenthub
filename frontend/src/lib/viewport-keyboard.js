// How much of the layout viewport an on-screen keyboard covers, as `--keyboard-inset` on the root
// element (#648). The session bar and the composer sit at the bottom of the Workspace now; on a
// browser that overlays the keyboard instead of resizing the page (iOS Safari, and Chrome without
// interactive-widget support), both would sit under it while the person types. The Workspace pads
// its bottom by this inset, so they stay above the keyboard and the conversation shrinks instead.
export function keyboardInset(win) {
  const viewport = win.visualViewport
  if (!viewport) return 0
  return Math.max(0, Math.round(win.innerHeight - viewport.height - viewport.offsetTop))
}

// Whether a keyboard is open, for either kind of browser: one shrinks the visual viewport over the
// page, the other the page itself. The tallest height seen at this width is the one without a
// keyboard; 150 px is more than a browser's own bars take and less than any keyboard.
const KEYBOARD_PX = 150
export function keyboardWatcher() {
  let width = 0, tallest = 0
  return win => {
    const height = win.visualViewport?.height ?? win.innerHeight
    if (win.innerWidth !== width) { width = win.innerWidth; tallest = 0 }
    tallest = Math.max(tallest, height)
    const field = win.document?.activeElement
    return tallest - height > KEYBOARD_PX && Boolean(field?.matches?.('textarea, input, [contenteditable="true"]'))
  }
}

export function watchKeyboardInset(win = window) {
  const viewport = win.visualViewport
  if (!viewport) return () => {}
  const root = win.document.documentElement
  const isOpen = keyboardWatcher()
  const update = () => {
    root.style.setProperty('--keyboard-inset', `${keyboardInset(win)}px`)
    root.toggleAttribute('data-keyboard-open', isOpen(win))
  }
  viewport.addEventListener('resize', update)
  viewport.addEventListener('scroll', update)
  update()
  return () => {
    viewport.removeEventListener('resize', update)
    viewport.removeEventListener('scroll', update)
  }
}
