<script setup>
// Repeat and time in words (#783), over the same cron expression and time zone as before. An
// expression the words cannot say keeps its own field.
import { computed, ref, useId } from 'vue'
import ScheduleFields from './ScheduleFields.vue'
import { fromCron, REPEATS, toCron } from '../lib/new-task.js'
const schedule = defineModel('schedule', { type: String, required: true })
const zone = defineModel('timeZone', { type: String, required: true })
// saved: the stored schedule while editing one (ScheduleFields shows its known next run).
defineProps({ saved: Object })
const id = useId()
const custom = ref(!fromCron(schedule.value))
const words = computed(() => fromCron(schedule.value))
const time = ref(words.value?.time || '07:00')
const repeat = computed(() => custom.value ? 'custom' : words.value?.repeat || '* * *')
function setRepeat(value) {
  custom.value = value === 'custom'
  if (!custom.value) schedule.value = toCron(value, time.value || '07:00')
}
// A time field being edited is empty in between; the last whole time stays until it is whole again.
function setTime(value) {
  if (!value) return
  time.value = value
  schedule.value = toCron(repeat.value, value)
}
</script>
<template>
  <div class="routine">
    <div class="words">
      <div><label :for="id + '-repeat'">Repeat</label>
        <select :id="id + '-repeat'" :value="repeat" data-routine-repeat @change="setRepeat($event.target.value)">
          <option v-for="option in REPEATS" :key="option.key" :value="option.key">{{ option.label }}</option>
          <option value="custom">Other (cron expression)</option>
        </select></div>
      <div v-if="!custom"><label :for="id + '-time'">Time</label>
        <input :id="id + '-time'" type="time" :value="time" data-routine-time @input="setTime($event.target.value)" /></div>
    </div>
    <ScheduleFields v-model:schedule="schedule" v-model:time-zone="zone" :cron="custom" :saved="saved"><slot /></ScheduleFields>
  </div>
</template>
<style scoped>
.words { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 4fr); gap: 10px; margin-bottom: 12px; }
.words label { color: var(--muted); font-size: 14px; font-weight: 400; }
.words :is(select, input) { min-height: 46px; }
</style>
