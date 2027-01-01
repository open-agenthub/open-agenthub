<script setup>
// A routine the cluster has no schedule for (#1043, docs/missing-schedules.md): it looks like any other and never
// runs. Shown in the lists and on the routine's page.
import { computed, inject, nextTick, ref } from 'vue'
import { api } from '../api.js'
import { sessionCapabilities } from '../lib/access.js'
import { formatNextRun } from '../lib/schedule.js'
import { notify } from '../lib/toasts.js'

const props = defineProps({ session: { type: Object, required: true }, readonly: { type: Boolean, default: false } })
const refresh = inject('refreshSessions', () => {})
const access = computed(() => sessionCapabilities(props.session))
const canManage = computed(() => !props.readonly && access.value.canManage)
const lost = computed(() => props.session.scheduleSources === 'lost')
const box = ref(null)
const busy = ref(false)
const error = ref('')

async function create() {
  if (busy.value) return
  busy.value = true
  const row = box.value?.closest('[data-session-item]')
  error.value = ''
  try {
    const session = await api.createScheduleAgain(props.session.id)
    notify({ kind: 'ok', text: `“${props.session.title}” has its schedule again.${session?.nextRunAt ? ` Next run: ${formatNextRun(session.nextRunAt, session.timeZone)}.` : ''}` })
  } catch (e) { error.value = String(e.message || e) }
  finally {
    // Also after an error: somebody else may have created it, or the hub may know by now.
    await refresh()
    busy.value = false
    // The button goes with the notice; a keyboard stays in its row.
    await nextTick()
    if (document.activeElement === document.body) row?.querySelector('[data-session-open]')?.focus()
  }
}
</script>

<template>
  <div v-if="session.scheduleState === 'missing'" ref="box" class="missing-schedule" data-missing-schedule>
    <p><strong>No schedule in the cluster.</strong> This routine does not run.
      <template v-if="canManage && lost"> The API sources that came with it were not stored, so it has to be created as a new routine.</template>
      <template v-else-if="canManage"> If you create the schedule again, it starts on its schedule right away, also if it was paused before.
        <template v-if="session.scheduleSources === 'unknown'"> If it was created with its own API sources, check them afterwards: the hub cannot tell whether they were stored.</template></template>
      <template v-else-if="!readonly && access.canWrite && session.sharedBy"> Ask {{ session.sharedBy }} to create it again.</template>
    </p>
    <button v-if="canManage && !lost" type="button" data-create-schedule :aria-disabled="busy ? 'true' : undefined" @click.stop="create">{{ busy ? 'Creating…' : 'Create schedule again' }}</button>
    <p v-if="error" class="error" role="alert" data-create-schedule-error>{{ error }}</p>
  </div>
</template>

<style scoped>
.missing-schedule { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-top: 6px; padding: 10px 12px; border-radius: 10px; background: var(--warn-surface); color: var(--text); cursor: default; }
p { flex: 1 1 260px; min-width: 0; margin: 0; font-size: 14px; line-height: 1.45; overflow-wrap: anywhere; }
button { flex: none; min-height: 32px; padding: 4px 14px; font-size: 14px; }
button[aria-disabled] { opacity: .55; cursor: default; }
.error { flex-basis: 100%; color: var(--danger); }
@media (pointer: coarse), (max-width: 760px) { button { min-height: 44px; } }
</style>
