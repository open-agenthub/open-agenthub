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

/** What is left: the source to use first. The last one stays even if it cannot work, to name its reason. */
export const speechSources = computed(() => {
  const all = config.dictationSources || []
  const left = all.filter((source, index) => index === all.length - 1 || !failed.has(source) && !inputUnavailable(source))
  return left
})
/** For the rest of this visit: a service that failed once would cost every message a second try. */
export function giveUp(source) {
  if (!speechSources.value.includes(source) || speechSources.value.length < 2) return false
  failed.add(source)
  switched.value = true
  return true
}
export function resetSources() { failed.clear(); switched.value = false }
