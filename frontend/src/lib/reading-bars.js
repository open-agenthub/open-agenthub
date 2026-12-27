// Whether a phone's bars give their room to the conversation (#783). They go while the person reads
// on, and come back on the way up and at the end. The result is for the caller to weigh: it keeps
// the bars when something in them is needed.
const STEP_PX = 24 // a thumb resting on the glass moves a few pixels
const END_PX = 48 // what the conversation itself counts as "at the end"
// Hiding the bars makes the conversation taller by what they took, composer included. Closer to the
// end than this, that alone would reach the end and bring them straight back.
const AWAY_PX = 360

export function readingBars() {
  let top = null, height = 0, width = 0, travelled = 0
  return {
    reset() { top = null; travelled = 0 },
    /** @returns {'hide'|'show'|null} */
    scrolled(el) {
      // A turned phone wraps the text anew and the browser corrects the position: nobody scrolled.
      if (el.clientWidth !== width) { top = null; travelled = 0; width = el.clientWidth }
      const left = el.scrollHeight - el.scrollTop - el.clientHeight
      const moved = top === null ? 0 : el.scrollTop - top
      const grown = top === null ? 0 : el.scrollHeight - height
      top = el.scrollTop; height = el.scrollHeight
      if (left < END_PX) { travelled = 0; return 'show' }
      // Earlier messages were put in above: the view moved by exactly what was added, nobody scrolled.
      if (grown > 0 && Math.abs(moved - grown) < 2) return null
      travelled = Math.sign(moved) === Math.sign(travelled) ? travelled + moved : moved
      if (travelled <= -STEP_PX) return 'show'
      if (travelled >= STEP_PX && left > AWAY_PX) return 'hide'
      return null
    }
  }
}
