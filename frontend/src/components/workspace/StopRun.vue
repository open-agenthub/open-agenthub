<script setup>
import { ref } from 'vue'
import { api } from '../../api.js'
import ActionDialog from '../ActionDialog.vue'

const props = defineProps({ session: { type: Object, required: true } })
const emit = defineEmits(['refresh'])
const dialog = ref(null)
const busy = ref(false)
const notice = ref('')
const old = ref(false)
const stopping = ref(false)
const explain = error => error.status === 409
  ? 'This run has changed or ended. Check the conversation before trying again.'
  : 'Could not confirm the stop. Check the run and try again.'

async function confirmStop() {
  if (busy.value) return
  const { id, title, mode } = props.session
  busy.value = true
  notice.value = ''
  try {
    const target = await api.checkRunStop(id)
    if (!dialog.value) return
    if (target.updateRuntime) { old.value = true; return }
    await dialog.value.open({
      title: 'Stop ' + (title || 'this run') + '?',
      message: 'You cannot continue from this point. Files and the conversation so far are kept, but the last output may be missing.' +
        (mode === 'Scheduled' ? ' The routine will still run on schedule.' : ''),
      action: 'Stop run', danger: true,
      run: async () => {
        try {
          const result = await api.stopRun(id, target)
          if (result?.updateRuntime) old.value = true
          else stopping.value = true
          emit('refresh')
        } catch (error) { throw new Error(explain(error)) }
      }
    })
  } catch (error) { notice.value = explain(error) }
  finally { busy.value = false }
}
</script>

<template>
  <span v-if="old" role="status">Update the session runtime to stop a run here. You can still use Ctrl+C in Terminal.</span>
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
