import { onBeforeUnmount, onMounted, ref } from 'vue'

// How far the hub's clock is ahead of this computer's. Deadlines are the hub's times: beside a computer
// clock that was 20 minutes slow, a session with 10 minutes left said 30 and warned of nothing (#925).
let offset = 0
const now = ref(Date.now())
let users = 0, timer
const tick = () => { now.value = Date.now() + offset }

/** Takes the hub's time from the `Date` header of an answer that has just arrived. */
export function setHubTime(date) {
  const ahead = Date.parse(date) - Date.now()
  if (!Number.isFinite(ahead)) return
  // The header has whole seconds and the answer was under way; less than this is no wrong clock.
  offset = Math.abs(ahead) < 5000 ? 0 : ahead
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
