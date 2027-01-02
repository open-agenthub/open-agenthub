import { computed, inject, provide, ref } from 'vue'
import { api, sharedFileDeletions } from '../api.js'

const key = Symbol('file deletions')
export const useFileDeletions = () => inject(key, null)

export function provideFileDeletions(props) {
  const rows = ref([])
  const deleted = computed(() => new Set(rows.value.flatMap(row => row.ids)))
  provide(key, { rows, deleted })

  // A batch can emit a notification per file. Coalesce bursts, but always read the last change.
  let current = null
  async function refresh() {
    if (current) { current.again = true; return }
    const request = current = { again: false }
    try {
      do {
        request.again = false
        const result = props.sharedToken ? await sharedFileDeletions(props.sharedToken)
          : await api.fileDeletions(props.session.id)
        if (request === current && Array.isArray(result)) rows.value = result
      } while (request === current && request.again)
    } catch { /* Older hubs lack this history. A missed notification is covered by the fallback refresh. */ }
    finally { if (request === current) current = null }
  }
  return { refresh, reset() { current = null; rows.value = [] } }
}
