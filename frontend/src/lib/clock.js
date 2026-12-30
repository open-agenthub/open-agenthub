import { onBeforeUnmount, onMounted, ref } from 'vue'

const now = ref(Date.now())
let users = 0, timer
const tick = () => { now.value = Date.now() }

/**
 * The time, for texts that change by themselves. One timer for the whole page: a countdown must not wait for
 * the next answer of the hub, which comes less often while the hub is in trouble.
 */
export function useClock() {
  tick()
  onMounted(() => { if (users++ === 0) timer = setInterval(tick, 15_000) })
  onBeforeUnmount(() => { if (--users === 0) clearInterval(timer) })
  return now
}
