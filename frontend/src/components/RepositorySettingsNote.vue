<script setup>
import { computed, ref } from 'vue'
import { api } from '../api.js'
import { useProgressWarnings } from '../lib/progress-warning.js'
import { couldNotLeaveOut, fileList, repositorySettingsState } from '../lib/repository-settings.js'
import { canApplyNow } from '../lib/resources.js'
import { notify } from '../lib/toasts.js'

const props = defineProps({
  session: { type: Object, required: true },
  // In the session's menu: what was left out is what the person chose, so it is no problem and carries no sign.
  // Everything else belongs to the problems.
  menu: { type: Boolean, default: false }
})
const emit = defineEmits(['restarted'])
const progress = useProgressWarnings()
const failed = computed(() => !props.menu && couldNotLeaveOut(props.session))
const state = computed(() => {
  const found = repositorySettingsState(props.session)
  return found && (found.kind === 'leftOut') === props.menu ? found : null
})
const restartable = computed(() => canApplyNow(props.session))
const armed = ref(false)
const busy = ref(false)
const error = ref('')
// The panel keeps its entries mounted while closed, so it disarms the button when it closes.
defineExpose({ disarm: () => { armed.value = false } })

const action = computed(() => failed.value ? 'Use them and start again' : restartable.value ? 'Use them and restart' : 'Use them from the next start')

async function allow() {
  // A restart interrupts a turn in progress, so it takes a second click. A failed session has none.
  if (restartable.value && !failed.value && !armed.value) { armed.value = true; return }
  const { id, repos = [] } = props.session
  if (restartable.value && !failed.value && !await progress.confirm(id, 'Restart')) { armed.value = false; return }
  busy.value = true
  error.value = ''
  let updated = null
  let restarted = failed.value
  try {
    updated = await api.updateSession(id, { repositorySettings: true })
    // Only the next default: the session itself has its value already.
    void api.rememberRepositorySettings(repos.map(repo => repo.url), true).catch(() => {})
    if (failed.value) updated = await api.resumeSession(id) || updated
    else if (restartable.value) {
      const result = await progress.saveBefore('Restart', version => version ? api.applySessionResources(id, version) : api.applySessionResources(id))
      // Nothing when the person rather keeps the session running; the choice is saved all the same.
      if (result) { updated = result; restarted = true }
    }
    notify({ kind: 'ok', text: failed.value ? 'Starting again with the repository’s agent settings.'
      : restarted ? 'Restarting with the repository’s agent settings. The conversation continues.'
        : 'Saved. The repository’s agent settings are used from the next start.' })
  } catch (e) {
    error.value = (updated ? 'Saved, but not restarted: ' : '') + String(e.message || e)
  } finally {
    busy.value = false
    armed.value = false
    if (updated) emit('restarted', updated)
  }
}
</script>

<template>
  <div v-if="failed || state" class="menu-info" data-repository-settings-note>
    <!-- The reason stands right above, in the startup failure. -->
    <strong v-if="failed">Repository’s agent settings</strong>
    <template v-else-if="state.kind === 'noAnswer'">
      <strong>Repository’s agent settings may be in use</strong>
      <span>This session did not confirm that they were left out. Its agent version may be too old.
        {{ session.outdatedImage ? 'Update and restart the session.' : 'Restart the session to try again.' }}</span>
    </template>
    <template v-else>
      <strong>{{ state.kind === 'kept' ? 'Some agent settings are still used' : 'Repository’s agent settings left out' }}</strong>
      <span v-if="state.present.length">Kept because of local changes: <b class="files">{{ fileList(state.present) }}</b></span>
      <span v-if="state.leftOut.length">{{ state.kind === 'kept' ? 'Left out: ' : '' }}<b class="files">{{ fileList(state.leftOut) }}</b></span>
    </template>
    <button v-if="state?.kind !== 'noAnswer' || failed" type="button" class="menu-item" :disabled="busy" data-repository-settings-allow @click="allow">
      {{ busy ? 'Working…' : armed ? 'Interrupt the turn and restart?' : action }}</button>
    <small v-if="error" class="problem-error" role="alert">{{ error }}</small>
  </div>
</template>

<style scoped>
.files { font-family: var(--mono); font-weight: 500; overflow-wrap: anywhere; }
</style>
