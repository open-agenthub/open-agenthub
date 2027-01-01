<script setup>
import { computed, onMounted, ref } from 'vue'
import { api } from '../../api.js'

const props = defineProps({ id: { type: String, required: true } })
const entries = ref([])
const latest = computed(() => entries.value[0])
const failed = ref(false)
const action = row => row.operation.endsWith('pause') ? 'Pause' : 'Resume'
const description = row => ({
  pending: action(row) + ' requested', paused: 'Paused', resumed: 'Resume requested',
  failed: action(row) + ' unconfirmed'
})[row.outcome] || action(row)

// Open with the menu so a session list never needs a request per session.
onMounted(async () => {
  try {
    const rows = await api.controlHistory(props.id)
    if (Array.isArray(rows)) entries.value = rows
  } catch { failed.value = true }
})
</script>

<template>
  <span v-if="failed">Could not load session actions. Reopen this menu to try again.</span>
  <div v-else-if="latest" class="history" data-control-history>
    <strong>{{ description(latest) }}</strong>
    <span>{{ latest.actor }} · {{ new Date(latest.at).toLocaleString() }}</span>
    <span>{{ latest.reason }}</span>
    <details v-if="entries.length > 1">
      <summary tabindex="0">Earlier actions</summary>
      <p v-for="row in entries.slice(1)" :key="row.id">
        {{ description(row) }} · {{ row.actor }} · {{ new Date(row.at).toLocaleString() }}<br>
        {{ row.reason }}
      </p>
    </details>
  </div>
</template>

<style scoped>
.history { overflow-wrap: anywhere; color: var(--text); }
.history > * { display: block; }
summary { display: list-item; cursor: pointer; min-height: 24px; }
@media (hover: none), (pointer: coarse), (max-width: 760px) { summary { min-height: 44px; } }
</style>
