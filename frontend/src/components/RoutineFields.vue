<script setup>
// Repeat and time in words (#783), over the same cron expression and time zone as before. An
// expression the words cannot say keeps its own field.
import { computed, ref, useId, watch } from 'vue'
import ScheduleFields from './ScheduleFields.vue'
import { fromCron, REPEATS, toCron } from '../lib/new-task.js'
const schedule = defineModel('schedule', { type: String, required: true })
const zone = defineModel('timeZone', { type: String, required: true })
// saved: the stored schedule while editing one (ScheduleFields shows its known next run).
defineProps({ saved: Object })
const id = useId()
const first = fromCron(schedule.value)
const custom = ref(!first)
const repeat = ref(first?.repeat || '* * *')
const time = ref(first?.time ?? '07:00')
// Without a whole time there is no schedule, and the model says so: keeping the last one saved a
// time the person had just cleared. The form refuses an empty schedule.
const missing = computed(() => !custom.value && !time.value)
function apply() { schedule.value = toCron(repeat.value, time.value) }
function setRepeat(value) {
  custom.value = value === 'custom'
  if (custom.value) return
  repeat.value = value
  apply()
}
function setTime(value) { time.value = value; apply() }
watch(schedule, value => {
  if (custom.value || value === toCron(repeat.value, time.value)) return
  const words = fromCron(value)
  if (words) { repeat.value = words.repeat; time.value = words.time } else custom.value = true
})
</script>
<template>
  <div class="routine">
    <div class="words" :class="{ single: custom }">
      <div><label :for="id + '-repeat'">Repeat</label>
        <select :id="id + '-repeat'" :value="custom ? 'custom' : repeat" data-routine-repeat @change="setRepeat($event.target.value)">
          <option v-for="option in REPEATS" :key="option.key" :value="option.key">{{ option.label }}</option>
          <option value="custom">Other (cron expression)</option>
        </select></div>
      <div v-if="!custom"><label :for="id + '-time'">Time</label>
        <input :id="id + '-time'" type="time" :value="time" data-routine-time :aria-invalid="missing ? 'true' : undefined" :aria-describedby="missing ? id + '-missing' : undefined"
          @input="setTime($event.target.value)" /></div>
    </div>
    <p v-if="missing" :id="id + '-missing'" class="missing" role="alert" data-routine-missing>Choose a time. The routine cannot be saved without one.</p>
    <ScheduleFields v-model:schedule="schedule" v-model:time-zone="zone" :cron="custom" :saved="saved"><slot /></ScheduleFields>
  </div>
</template>
<style scoped>
.words { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 4fr); gap: 10px; margin-bottom: 12px; }
.words.single { grid-template-columns: minmax(0, 1fr); }
.words label { color: var(--muted); font-size: 14px; font-weight: 400; }
.words :is(select, input) { min-height: 46px; }
.words input[aria-invalid] { border-color: var(--danger); }
.missing { margin: 0 0 12px; color: var(--danger); font-size: 14px; }
</style>
