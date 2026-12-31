import { computed, reactive, ref } from 'vue'
import { config } from '../../auth.js'
import { inputUnavailable } from './input.js'

// The places the operator allows speech to be recognised, in order (docs/voice-input.md). The hub sends
// them; the page only ever moves on to a later one. The other way, from the operator's own service to the
// browser vendor, does not exist here, and the hub refuses to be configured for it.
const failed = reactive(new Set())
/** Said where the person looks after a switch, until they speak again. */
export const switched = ref(false)
export const SWITCHED = 'Your browser’s speech service did not work. Your voice now goes through this hub to its transcription service.'
export const SWITCHED_NOTE = SWITCHED + ' Please say it again.'

/** What can be used, in order. With nothing left the last one stays, to name its reason. */
export const speechSources = computed(() => {
  const all = config.dictationSources || []
  const left = all.filter(source => !failed.has(source) && !inputUnavailable(source))
  return left.length ? left : all.slice(-1)
})
/** False when there is no later place that can listen: asking for a microphone it cannot use helps nobody.
    For the rest of this visit: a service that failed once would cost every message a second try. */
export function giveUp(source) {
  const left = speechSources.value
  if (!left.includes(source) || left.indexOf(source) === left.length - 1) return false
  failed.add(source)
  switched.value = true
  return true
}
export function resetSources() { failed.clear(); switched.value = false }
