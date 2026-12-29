// A conversation hidden behind the terminal or a pane has no height, so it cannot follow what comes in:
// it came back at the old place, with the newest answers below the fold (#826). Calls `shown` each time
// the element gets its height back, before the browser paints it. Returns the function that stops it.
export function onShownAgain(element, shown) {
  if (!element || typeof ResizeObserver === 'undefined') return () => {}
  let hidden = false
  const observer = new ResizeObserver(() => {
    if (!element.clientHeight) hidden = true
    else if (hidden) { hidden = false; shown() }
  })
  observer.observe(element)
  return () => observer.disconnect()
}
