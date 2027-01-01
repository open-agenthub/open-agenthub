import { onBeforeUnmount, onMounted, ref } from 'vue'

// The hub's time at its last answer, and both clocks of this computer at that moment. Deadlines are the hub's
// times: beside a computer clock that was 20 minutes slow, a session with 10 minutes left said 30 and warned
// of nothing (#925).
let answer = null
// The clock that has moved more since then: performance.now() does not notice when somebody sets the
// computer's clock back, and the computer's clock goes on during sleep, when the other can stand still.
export const hubNow = () => answer ? answer.hub + Math.max(performance.now() - answer.page, Date.now() - answer.wall) : Date.now()
const now = ref(Date.now())
let users = 0, timer
const tick = () => { now.value = hubNow() }

// A day: nobody keeps a session list longer, and a larger number is a broken proxy.
const MAX_AGE = 86_400

/** Takes the hub's time from an answer that has just arrived: `Date`, and `Age` if something kept it for a while. */
export function setHubTime(headers) {
  const age = headers?.get('Age')
  const kept = /^\d+$/.test(age ?? '') && Number(age) <= MAX_AGE ? Number(age) * 1000 : 0
  const hub = Date.parse(headers?.get('Date')) + kept, wall = Date.now()
  if (!Number.isFinite(hub)) return
  // The header has whole seconds and the answer was under way; less than this is no wrong clock.
  answer = { hub: Math.abs(hub - wall) < 5000 ? wall : hub, wall, page: performance.now() }
  tick()
}

/**
 * The hub's time, for texts that change by themselves. One timer for the whole page: a countdown must not wait for
 * the next answer of the hub, which comes less often while the hub is in trouble.
 */
export function useClock() {
  tick()
  onMounted(() => { if (users++ === 0) timer = setInterval(tick, 15_000) })
  onBeforeUnmount(() => { if (--users === 0) clearInterval(timer) })
  return now
}
