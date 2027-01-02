<script setup>
import { ref, watchEffect } from 'vue'
import { useFileDeletions } from '../lib/file-deletions.js'
import { savedExact } from '../lib/files.js'

const history = useFileDeletions()
const props = defineProps({ recentOnly: Boolean })
const rows = ref([])
// The conversation has no shared last-message clock. Files keeps the complete history.
watchEffect(onCleanup => {
  const all = history?.rows.value ?? []
  if (!props.recentOnly) { rows.value = all; return }
  let timer
  function refresh() {
    const now = Date.now()
    const expires = row => Date.parse(row.at) + 86400000
    rows.value = all.filter(row => expires(row) > now)
    if (rows.value.length) timer = setTimeout(refresh, Math.min(86400000, expires(rows.value.at(-1)) - now))
  }
  refresh()
  onCleanup(() => clearTimeout(timer))
})
function receipt(row) {
  const count = row.ids.length
  const rest = count - row.names.length
  return `Agent deleted ${count} ${count === 1 ? 'file' : 'files'} · ${savedExact(row.at)} · ` +
    row.names.join(', ') + (rest ? ` and ${rest} more` : '')
}
</script>

<template>
  <section v-if="rows.length" aria-label="Files deleted by the agent" class="deletion-lines">
    <details v-if="rows.length > 1">
      <summary>Earlier deletions ({{ rows.length - 1 }})</summary>
      <p v-for="row in rows.slice(1).reverse()" :key="row.batch">{{ receipt(row) }}</p>
    </details>
    <p v-for="row in rows.slice(0, 1)" :key="row.batch" role="status">{{ receipt(row) }}</p>
  </section>
</template>

<style scoped>
.deletion-lines { font-size: 13px; color: var(--muted-2); overflow-wrap: anywhere; }
p { margin: 6px 0; }
summary { cursor: pointer; min-height: 28px; }
@media (pointer: coarse), (max-width: 760px) { summary { min-height: 44px; } }
</style>
