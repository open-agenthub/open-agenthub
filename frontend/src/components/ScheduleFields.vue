<script setup>
import { ref, useId, watch } from 'vue'
import { api } from '../api.js'
import { browserZone, formatNextRun } from '../lib/schedule.js'

const schedule = defineModel('schedule', { type: String, required: true })
const zone = defineModel('timeZone', { type: String, required: true })
// cron: false where the page says the repeat in words; the time zone and the next run always show.
const props = defineProps({ saved: Object, cron: { type: Boolean, default: true } })
const id = useId()
const zones = [...new Set(['Etc/UTC', browserZone(), zone.value, ...(Intl.supportedValuesOf?.('timeZone') || [])])]
const preview = ref('')
watch([schedule, zone, () => props.saved?.nextRunAt], ([cron, timeZone], _, cleanup) => {
  if (props.saved && cron === props.saved.schedule && timeZone === (props.saved.timeZone || 'Etc/UTC')) {
    preview.value = formatNextRun(props.saved.nextRunAt, timeZone)
    return
  }
  preview.value = ''
  if (!cron || !timeZone) return
  // A slow response for a previous edit must never label the new expression.
  let current = true
  const timer = setTimeout(async () => {
    try {
      const result = await api.previewSchedule(cron, timeZone)
      if (current) preview.value = formatNextRun(result.nextRunAt, timeZone)
    } catch (error) {
      if (current) preview.value = error.status === 400 ? 'Check the cron expression and time zone' : 'Preview unavailable'
    }
  }, 300)
  cleanup(() => { current = false; clearTimeout(timer) })
}, { immediate: true })
</script>

<template>
  <div class="field">
    <div class="schedule-fields" :class="{ single: !cron }">
      <div v-show="cron">
        <label :for="id">Schedule (cron)</label>
        <input :id="id" v-model="schedule" class="mono short" data-schedule maxlength="128" placeholder="0 6 * * 1-5" />
      </div>
      <div>
        <label :for="id + '-zone'">Time zone</label>
        <input :id="id + '-zone'" v-model="zone" :list="id + '-zones'" data-time-zone maxlength="128"
          autocomplete="off" spellcheck="false" placeholder="Search by city" @focus="$event.target.select()" />
        <datalist :id="id + '-zones'"><option v-for="name in zones" :key="name" :value="name" /></datalist>
      </div>
    </div>
    <slot />
    <small data-next-run aria-live="polite">Next run: {{ preview || '…' }}</small>
  </div>
</template>

<style scoped>
.schedule-fields { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: 12px; }
.mono { font-family: var(--mono); }
small { display: block; color: var(--muted-2); margin-top: 6px; overflow-wrap: anywhere; }
.schedule-fields.single { grid-template-columns: 1fr; }
@media (max-width: 760px) { .schedule-fields { grid-template-columns: 1fr; } }
@media (pointer: coarse) { input { min-height: 44px; } }
</style>
