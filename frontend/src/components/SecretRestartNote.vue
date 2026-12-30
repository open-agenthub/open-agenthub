<script setup>
import { useProgressWarnings } from '../lib/progress-warning.js'
// A running container keeps the environment it started with; files in ~/.secrets follow a change
// within about a minute, variables do not (#255, docs/session-secrets.md). The hub reports that
// difference as `secretsPendingRestart`, and this says so where the change was made, with the
// restart that applies it. Two clicks, because a restart interrupts a turn in progress.
import { ref } from 'vue'
import { api } from '../api.js'
import { canApplyNow } from '../lib/resources.js'
import { notify } from '../lib/toasts.js'

const progress = useProgressWarnings()
const props = defineProps({
  session: { type: Object, required: true },
  // Shown in lists of several sessions (Settings → Secrets) so each note names its session.
  named: { type: Boolean, default: false },
  // An entry of the session's ⚠ problems indicator (#684): the Workspace no longer gives these a
  // line above the conversation, so the state is a short entry there and the outcome a toast.
  menu: { type: Boolean, default: false },
  // Right after an answer (SecretRequestCard), which has said already why a restart is needed.
  brief: { type: Boolean, default: false }
})
const emit = defineEmits(['restarted'])

const armed = ref(false)
const resyncing = ref(false)
const resyncError = ref('')

// #303: copies withdrawn after a failed rewrite. Retrying writes them again; it restarts nothing.
async function resync() {
  resyncing.value = true
  resyncError.value = ''
  try {
    emit('restarted', await api.resyncSessionSecrets(props.session.id))
    if (props.menu) notify({ kind: 'ok', text: 'Secrets written again.' })
  }
  catch (e) { resyncError.value = String(e.message || e) }
  finally { resyncing.value = false }
}
const busy = ref(false)
const error = ref('')
// The problems panel keeps its entries mounted while closed (v-show), so it disarms the button
// when it closes; otherwise one click after reopening restarted at once (#684 review).
function disarm() { armed.value = false }
defineExpose({ disarm })

async function restart() {
  // A schedule's template update restarts nothing, so it needs no second click.
  if (!armed.value && !props.session.scheduleSecretsOutdated) { armed.value = true; return }
  // A cancelled warning disarms too: left armed, the next click would restart without a second look.
  if (!props.session.scheduleSecretsOutdated && !await progress.confirm(props.session.id, 'Restart')) { armed.value = false; return }
  busy.value = true
  error.value = ''
  try {
    // apply-resources restarts for changed variables too, with the same checks: interactive,
    // running, state saved first so the conversation continues.
    const id = props.session.id
    const result = await progress.saveBefore('Restart', version => version
      ? api.applySessionResources(id, version) : api.applySessionResources(id))
    if (result === null) return
    emit('restarted', result)
    if (props.menu) notify({ kind: 'ok', text: props.session.scheduleSecretsOutdated
      ? 'Schedule updated: the next run starts with the current secrets.'
      : 'Restarting to apply the secret changes. The conversation continues after the restart.' })
  } catch (e) {
    error.value = String(e.message || e)
  } finally {
    busy.value = false
    armed.value = false
  }
}
</script>

<template>
  <template v-if="menu">
    <div v-if="session.secretsWithdrawn" class="menu-info" :data-secrets-withdrawn-note="session.id">
      <strong>Secrets withdrawn</strong>
      <span>An update could not be written, so the session has no secret files<template v-if="session.mode === 'Scheduled'"> and its next runs no variables</template>
        until they are written again.</span>
      <button type="button" class="menu-item" :disabled="resyncing" data-secrets-resync @click="resync">{{ resyncing ? 'Retrying…' : 'Write secrets again' }}</button>
      <small v-if="resyncError" class="err" role="alert">{{ resyncError }}</small>
    </div>
    <div v-if="session.scheduleSecretsOutdated" class="menu-info" :data-schedule-secrets-note="session.id">
      <strong>Schedule has old secrets</strong>
      <span>The next run would start with the previous secret variables; its schedule could not be updated.</span>
      <button type="button" class="menu-item" :disabled="busy" data-schedule-secrets-update @click="restart">{{ busy ? 'Updating…' : 'Update schedule' }}</button>
      <small v-if="error" class="err" role="alert">{{ error }}</small>
    </div>
    <div v-else-if="session.secretsPendingRestart" class="menu-info" :data-secret-restart-note="session.id">
      <strong>Restart to apply secret changes</strong>
      <!-- One span: the panel's entry is a flex column, and loose text around <code> would become three items. -->
      <span>The running agent still has the previous secret variables<template v-if="!session.secretsWithdrawn">; files in <code>~/.secrets</code> are already current</template>.</span>
      <button v-if="canApplyNow(session)" type="button" class="menu-item" :class="{ armed }" :disabled="busy" data-secret-restart
        @click="restart">{{ busy ? 'Restarting…' : armed ? 'Really restart? A turn in progress is interrupted' : 'Restart now' }}</button>
      <span v-else class="later">Not running interactively: they apply at its next start.</span>
      <small v-if="error" class="err" role="alert">{{ error }}</small>
    </div>
  </template>
  <template v-else-if="session.secretsWithdrawn || session.scheduleSecretsOutdated || session.secretsPendingRestart">
  <div v-if="session.secretsWithdrawn" class="secret-restart" role="status" :data-secrets-withdrawn-note="session.id">
    <span><template v-if="named">“{{ session.title || session.id }}”: </template>this session's secrets are withdrawn
      after an update could not be written, so no stale value stays behind. Its files in <code>~/.secrets</code>
      <template v-if="session.mode === 'Scheduled'">and its next runs</template> have none until they are written again,
      which is retried at the next secret or project change.</span>
    <button type="button" :disabled="resyncing" data-secrets-resync @click="resync">{{ resyncing ? 'Retrying…' : 'Retry' }}</button>
    <small v-if="resyncError" class="err" role="alert">{{ resyncError }}</small>
  </div>
  <div v-if="session.scheduleSecretsOutdated" class="secret-restart" role="status" :data-schedule-secrets-note="session.id">
    <span><template v-if="named">“{{ session.title || session.id }}”: </template>the next scheduled run would still start with
      the previous secret variables, because its schedule could not be updated. It is retried at the next secret or project change.</span>
    <button type="button" :disabled="busy" data-schedule-secrets-update @click="restart">{{ busy ? 'Updating…' : 'Update schedule' }}</button>
    <small v-if="error" class="err" role="alert">{{ error }}</small>
  </div>
  <div v-else-if="session.secretsPendingRestart" class="secret-restart" role="status" :data-secret-restart-note="session.id">
    <span v-if="!brief"><template v-if="named">“{{ session.title || session.id }}”: </template>changed secret variables reach the agent
      at its next start; the running process still has the previous ones<template v-if="session.secretsWithdrawn">, including
      any secret deleted since it started</template>.<template v-if="!session.secretsWithdrawn"> Files in <code>~/.secrets</code> are already current.</template></span>
    <button v-if="canApplyNow(session)" type="button" :class="{ armed }" :disabled="busy" data-secret-restart
      @click="restart">{{ busy ? 'Restarting…' : armed ? 'Really restart? A turn in progress is interrupted' : 'Restart now' }}</button>
    <span v-else class="later">It is not running interactively, so it is not restarted for them.</span>
    <small v-if="error" class="err" role="alert">{{ error }}</small>
  </div>
  </template>
</template>

<style scoped>
.secret-restart { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin: 8px 0; padding: 8px 10px; border: 1px solid var(--warn); border-radius: 8px; font-size: 12px; color: var(--text); line-height: 1.5; }
.secret-restart span { flex: 1 1 240px; min-width: 0; }
code { font-family: var(--mono); font-size: 11px; }
button { width: auto; padding: 3px 10px; font-size: 12px; }
button.armed { border-color: var(--warn); color: var(--warn); }
.later { color: var(--muted-3); }
/* Inside the problems panel the entry takes the panel's own .menu-info layout (TerminalView). */
.menu-info .later, .menu-info .err { display: block; }
.menu-info button.menu-item { display: block; width: auto; padding: 6px 0; font-size: 13px; }
.err { flex-basis: 100%; color: var(--danger); font-family: var(--mono); }
</style>
