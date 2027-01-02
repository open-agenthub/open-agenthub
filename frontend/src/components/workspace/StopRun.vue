<script setup>
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { api } from '../../api.js'
import ActionDialog from '../ActionDialog.vue'

const props = defineProps({ session: { type: Object, required: true } })
const emit = defineEmits(['refresh'])
const dialog = ref(null)
const busy = ref(false)
const notice = ref('')
const pending = shallowRef(null)
let deadline
function follow(target) {
  clearTimeout(deadline)
  notice.value = ''
  pending.value = target
  if (target && !target.updateRuntime) {
    deadline = setTimeout(() => {
      // Keep tracking this target so the next run cannot inherit the warning.
      notice.value = 'Could not confirm the stop. Check the run and try again.'
    }, 60_000)
  }
}
onBeforeUnmount(() => clearTimeout(deadline))
const stopping = computed(() => !!pending.value && !pending.value.updateRuntime && !notice.value)
// What is on the page, for a hint elsewhere that names the button.
defineExpose({ stopping, offered: computed(() => !pending.value?.updateRuntime && !stopping.value) })

// A sleeping tab can miss the end of one routine run and wake up in the next.
watch(() => props.session, async session => {
  const prior = pending.value
  if (!prior) return
  try {
    const current = await api.checkRunStop(session.id)
    if (pending.value === prior && (current.launch !== prior.launch || current.pod !== prior.pod)) follow(null)
  } catch { /* The pod can disappear before the session list shows its end. */ }
})
const explain = error => error.status === 409
  ? 'This run has changed or ended. Check the conversation before trying again.'
  : 'Could not confirm the stop. Check the run and try again.'

async function confirmStop() {
  if (busy.value) return
  const { id, title, mode } = props.session
  busy.value = true
  follow(null)
  try {
    const target = await api.checkRunStop(id)
    if (!dialog.value) return
    if (target.updateRuntime) { follow(target); return }
    await dialog.value.open({
      title: 'Stop ' + (title || 'this run') + '?',
      message: 'You cannot continue from this point. Files and the conversation so far are kept, but the last output may be missing.' +
        (mode === 'Scheduled' ? ' The routine will still run on schedule.' : ''),
      action: 'Stop run', danger: true,
      run: async () => {
        try {
          const result = await api.stopRun(id, target)
          if (dialog.value) follow(result?.updateRuntime ? result : target)
          emit('refresh')
        } catch (error) { throw new Error(explain(error)) }
      }
    })
  } catch (error) { notice.value = explain(error) }
  finally { busy.value = false }
}
</script>

<template>
  <span v-if="pending?.updateRuntime" role="status">Update the session runtime to stop a run here. You can still use Ctrl+C in Terminal.</span>
  <span v-else-if="stopping" role="status">Stopping and saving…</span>
  <template v-else>
    <span v-if="notice" role="alert">{{ notice }}</span>
    <button type="button" class="danger stop" :aria-disabled="busy" @click="confirmStop">Stop run</button>
  </template>
  <Teleport to="body"><ActionDialog ref="dialog" /></Teleport>
</template>

<style scoped>
.stop { margin-inline-start: auto; flex: none; white-space: nowrap; }
@media (max-width: 640px) { .stop { min-height: 44px; } }
</style>
