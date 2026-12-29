<script setup>
// What a project gives to its sessions: secrets and, since #857, MCP servers (docs/project-mcp-servers.md).
//
// Which stored secrets a project's sessions receive (docs/session-secrets.md). A session in the
// project gets this selection unless its own dialog narrows it; narrowing the project here takes a
// secret away from its running sessions as well. Since #329 it is the same segmented control as a
// session's, with the two levels a project has: a selection is all or nothing per secret, and what
// a project selects already passes to child sessions in it, so there is no "this session" level.
import { computed, onMounted, ref } from 'vue'
import { api } from '../api.js'
import { deliveryLabel, hasNamesake, secretConflicts } from '../lib/secrets.js'
import { mcpBadgeLabel } from '../lib/agent.js'
import { mcpProblemLabel } from '../lib/project-mcp.js'
import SecretConflictNote from './SecretConflictNote.vue'
import SecretLevels from './SecretLevels.vue'

const LEVELS = [
  { value: 'none', label: 'Not allowed' },
  { value: 'project', label: 'Sessions in this project' }
]

const props = defineProps({ project: { type: Object, required: true } })
const emit = defineEmits(['close', 'saved'])

const secrets = ref([])
const selected = ref([...(props.project.secretIds || [])])
const loaded = ref(false)
const busy = ref(false)
const error = ref('')
// A project selecting two secrets that land in the same place would hand both to every session in
// it; the hub refuses that, and the dialog says so before Save (#253).
const ticked = computed(() => secrets.value.filter(s => selected.value.includes(s.id)))
const clash = computed(() => secretConflicts(ticked.value).length > 0)

const library = ref([])
const chosenServers = ref((props.project.mcpServers || []).map(s => s.id))
const serversChanged = ref(false)
// A server that is selected but no longer in the library still has its row, or nobody could take it out.
const servers = computed(() => {
  const selectedBefore = new Map((props.project.mcpServers || []).map(s => [s.id, s]))
  return [...library.value.map(s => ({ ...s, problem: selectedBefore.get(s.id)?.problem })),
    ...[...selectedBefore.values()].filter(s => !library.value.some(known => known.id === s.id))]
})

onMounted(async () => {
  const [stored, saved] = await Promise.allSettled([api.listSecrets(), api.mcpServers()])
  if (stored.status === 'fulfilled') { secrets.value = stored.value || []; loaded.value = true }
  if (saved.status === 'fulfilled') library.value = saved.value || []
  const failed = [stored, saved].find(result => result.status === 'rejected')
  if (failed) error.value = String(failed.reason?.message || failed.reason)
})

function choose(id, level) {
  selected.value = level === 'project' ? [...selected.value, id] : selected.value.filter(item => item !== id)
}

async function save() {
  busy.value = true
  error.value = ''
  try {
    // Only ids that are still stored: one removed since the project was loaded would be a 400.
    const ids = secrets.value.map(s => s.id).filter(id => selected.value.includes(id))
    const changes = { secretIds: ids }
    // Left out when nobody touched it: another window may have changed it since this one was opened.
    if (serversChanged.value) changes.mcpServerIds = chosenServers.value
    emit('saved', await api.updateProject(props.project.id, changes))
  } catch (e) {
    error.value = String(e.message || e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="overlay" data-project-secrets @click.self="$emit('close')">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="project-settings-title">
      <h3 id="project-settings-title">Settings of “{{ project.name }}”</h3>
      <h4>Secrets</h4>
      <p class="note">Sessions in this project, and the child sessions they start in it, receive what is
        allowed here unless a session narrows it. Files reach running sessions within about a minute,
        variables at their next start.</p>
      <p v-if="loaded && !secrets.length && !error" class="note" data-project-secrets-empty>No secrets stored yet —
        add them under Settings → Secrets.</p>
      <div v-for="secret in secrets" :key="secret.id" class="secret-row">
        <span :id="`project-secret-${secret.id}`" class="name"><code>{{ secret.name }}</code> <small v-if="hasNamesake(secrets, secret)" class="dim" :data-secret-id="secret.id">{{ secret.id }}</small> <span class="kind">{{ deliveryLabel(secret.delivery) }}</span><span v-if="secret.description" class="dim desc">{{ secret.description }}</span></span>
        <SecretLevels :levels="LEVELS" :model-value="selected.includes(secret.id) ? 'project' : 'none'"
          :labelledby="`project-secret-${secret.id}`" :data-project-secret="secret.id" @update:model-value="choose(secret.id, $event)" />
      </div>
      <SecretConflictNote :secrets="ticked" subject="Every session in this project" />
      <h4>MCP servers</h4>
      <p class="note">Tools and data every session in this project gets, in addition to its own. If a session has
        its own server of the same name, that one is used.</p>
      <p v-if="loaded && !servers.length && !error" class="note" data-project-mcp-empty>No MCP servers saved yet —
        add them under Settings → MCP servers.</p>
      <label v-for="server in servers" :key="server.id" class="server">
        <input v-model="chosenServers" type="checkbox" :value="server.id" :data-project-mcp="server.id" @change="serversChanged = true" />
        <span>{{ server.name }} <span v-if="server.kind" class="kind">{{ mcpBadgeLabel(server) }}</span>
          <span v-if="server.problem" class="problem" :data-project-mcp-problem="server.problem">⚠ Not added to sessions: {{ mcpProblemLabel(server.problem) }}</span></span>
      </label>
      <p class="note applies" data-project-mcp-applies>Applies to sessions of this project at their next start. Running sessions keep their servers.</p>
      <p v-if="error" class="err" data-project-secrets-error>{{ error }}</p>
      <div class="row">
        <button class="primary" data-project-secrets-save :disabled="busy || !loaded || clash" @click="save">{{ busy ? 'Saving…' : 'Save' }}</button>
        <button @click="$emit('close')">Cancel</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; z-index: 50; display: flex; align-items: flex-start; justify-content: center; overflow-y: auto; padding: 24px; background: var(--overlay); }
.modal { width: 480px; max-width: 100%; padding: 22px; border: 1px solid var(--border-2); border-radius: var(--radius-lg); background: var(--panel); }
h3 { margin: 0 0 6px; font-size: 18px; }
h4 { margin: 18px 0 4px; color: var(--strong); font: 600 15px/1.4 var(--ui); }
.server { display: flex; align-items: center; gap: 10px; min-height: 28px; margin: 4px 0; color: var(--text); font-size: 13px; overflow-wrap: anywhere; cursor: pointer; }
.server input { flex: none; width: auto; }
.problem { display: block; color: var(--warn-text, var(--text)); font-size: 12px; }
.applies { margin-top: 8px; }
@media (pointer: coarse), (max-width: 760px) { .server { min-height: 44px; } }
.note { margin: 0 0 14px; color: var(--muted-2); font-size: 12px; line-height: 1.5; }
.secret-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin: 8px 0; font-size: 13px; color: var(--text); }
.name { flex: 1 1 140px; min-width: 0; overflow-wrap: anywhere; }
code { font-family: var(--mono); font-size: 12px; }
.kind { display: inline-block; margin-left: 6px; padding: 1px 6px; border: 1px solid var(--border-2); border-radius: 4px; color: var(--muted-3); font-size: 11px; font-weight: 700; }
.dim { color: var(--faint); font-weight: 400; }
.desc { margin-left: 6px; }
.err { color: var(--danger); font: 12px var(--mono); }
.row { display: flex; gap: 10px; margin-top: 16px; }
</style>
