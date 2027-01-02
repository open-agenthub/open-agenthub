<script setup>
import { useFileDeletions } from '../lib/file-deletions.js'
import { savedExact } from '../lib/files.js'

const history = useFileDeletions()
function receipt(row) {
  const count = row.ids.length
  const rest = count - row.names.length
  return `Agent deleted ${count} ${count === 1 ? 'file' : 'files'} · ${savedExact(row.at)} · ` +
    row.names.join(', ') + (rest ? ` and ${rest} more` : '')
}
</script>

<template>
  <section v-if="history?.rows.value.length" aria-label="Files deleted by the agent" class="deletion-lines">
    <details v-if="history.rows.value.length > 1">
      <summary>Earlier deletions ({{ history.rows.value.length - 1 }})</summary>
      <p v-for="row in history.rows.value.slice(1).reverse()" :key="row.batch">{{ receipt(row) }}</p>
    </details>
    <p v-for="row in history.rows.value.slice(0, 1)" :key="row.batch" role="status">{{ receipt(row) }}</p>
  </section>
</template>

<style scoped>
.deletion-lines { font-size: 13px; color: var(--muted-2); overflow-wrap: anywhere; }
p { margin: 6px 0; }
summary { cursor: pointer; min-height: 28px; }
@media (pointer: coarse), (max-width: 760px) { summary { min-height: 44px; } }
</style>
