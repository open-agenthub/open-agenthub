<script setup>
// What a project gives to its sessions: secrets and, since #857, MCP servers (docs/project-mcp-servers.md).
//
// Which stored secrets a project's sessions receive (docs/session-secrets.md). A session in the
// project gets this selection unless its own dialog narrows it; narrowing the project here takes a
// secret away from its running sessions as well. Since #329 it is the same segmented control as a
// session's, with the two levels a project has: a selection is all or nothing per secret, and what
// a project selects already passes to child sessions in it, so there is no "this session" level.
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../api.js'
import { deliveryLabel, hasNamesake, secretConflicts } from '../lib/secrets.js'
import { mcpBadgeLabel } from '../lib/agent.js'
import { focusableIn, trapKeydown } from '../lib/focus-trap.js'
import McpServerCard from './McpServerCard.vue'
import { MCP_CUT_OFF, mcpProblemLabel } from '../lib/project-mcp.js'
import SecretConflictNote from './SecretConflictNote.vue'
import ProjectSecretForm from './ProjectSecretForm.vue'
import SecretLevels from './SecretLevels.vue'

const LEVELS = [
  { value: 'none', label: 'Not allowed' },
  { value: 'project', label: 'Sessions in this project' }
]

const props = defineProps({ project: { type: Object, required: true } })
const emit = defineEmits(['close', 'saved', 'updated'])

const secrets = ref([])
const library = ref([])
const loaded = ref(false)
const busy = ref(false)
const error = ref('')

// The stored state this dialog works from, and apart from it what the person changed. Sending the whole selection
// put back what another window had withdrawn since; a change is kept as "this one on" or "this one off" instead,
// so it can be laid over a newer state too.
const base = ref(props.project)
const controls = ref(null)
const controlsAllowed = computed(() => controls.value ?? base.value.agentControls !== false)
const secretChoices = ref({})
const serverChoices = ref({})
const secretIds = project => project.secretIds || []
const serverIds = project => (project.mcpServers || []).map(s => s.id)
const apply = (stored, choices) => [...stored.filter(id => choices[id] !== false),
  ...Object.keys(choices).filter(id => choices[id] && !stored.includes(id))]
const selected = computed(() => apply(secretIds(base.value), secretChoices.value))
const chosenServers = computed(() => apply(serverIds(base.value), serverChoices.value))
/** Without the choices the stored state already has. */
const open = (stored, choices) => Object.fromEntries(Object.entries(choices).filter(([id, on]) => on !== stored.includes(id)))
function choose(id, level) { secretChoices.value = open(secretIds(base.value), { ...secretChoices.value, [id]: level === 'project' }) }
function chooseServer(id, on) { serverChoices.value = open(serverIds(base.value), { ...serverChoices.value, [id]: on }) }
// Stored, but not everywhere yet: the next save repeats that part although nothing in it is left to change.
const unfinished = ref({ secrets: false, servers: false })
const secretsTouched = computed(() => unfinished.value.secrets || Object.keys(secretChoices.value).length > 0)
const serversTouched = computed(() => unfinished.value.servers || Object.keys(serverChoices.value).length > 0)
const withdrawing = computed(() => Object.values(serverChoices.value).includes(false))
// Rows another window changed while this one was open.
const changedElsewhere = ref(new Set())
const notice = ref('')

// A project selecting two secrets that land in the same place would hand both to every session in
// it; the hub refuses that, and the dialog says so before Save (#253).
const ticked = computed(() => secrets.value.filter(s => selected.value.includes(s.id)))
const clash = computed(() => secretConflicts(ticked.value).length > 0)

// A server that is selected but no longer in the library still has its row, or nobody could take it out.
const servers = computed(() => {
  const stored = new Map([...(props.project.mcpServers || []), ...(base.value.mcpServers || [])].map(s => [s.id, s]))
  return [...library.value.map(s => ({ ...s, problem: stored.get(s.id)?.problem })),
    ...[...stored.values()].filter(s => !library.value.some(known => known.id === s.id)).map(s => ({ ...s, withdrawn: true }))]
})

const modal = ref(null)
const saveButton = ref(null)
const opener = document.activeElement
// On the document: while saving, the focused button is disabled and the focus falls back to the page behind.
const adding = ref(false)
const trigger = ref(null)
// An MCP server is entered with the same form as in Settings. It goes to the library at once, and to the project
// with the next save, like a server that was ticked.
// The card's "pending" is not handled: the hub answers it only when an entry is changed or deleted, and here one is created.
const addingServer = ref(false)
const serverTrigger = ref(null)
async function finishServer() {
  addingServer.value = false
  await nextTick()
  serverTrigger.value?.focus()
}
function serverStored(server) {
  library.value = [...library.value, server]
  chooseServer(server.id, true)
  notice.value = `“${server.name}” is in your library and ticked. Save to give it to the project.`
}
function finishAdding() {
  adding.value = false
  emit('updated')
  nextTick(() => trigger.value?.focus())
}
function stored(secret) {
  secrets.value.push(secret)
}
function added(project, secret) {
  // Leave the versions of unrelated settings alone so a concurrent edit still conflicts.
  base.value = { ...base.value, secretIds: project.secretIds, secretsVersion: project.secretsVersion }
  secretChoices.value = open(secretIds(project), secretChoices.value)
  unfinished.value.secrets = false
  notice.value = secret.name + ' added to this project.'
  error.value = ''
  finishAdding()
}
const onKeydown = event => trapKeydown(event, modal.value, () => {
  if (!busy.value) adding.value ? finishAdding() : addingServer.value ? finishServer() : emit('close')
})

onMounted(async () => {
  document.addEventListener('keydown', onKeydown)
  modal.value.focus()
  const [stored, saved] = await Promise.allSettled([api.listSecrets(), api.mcpServers()])
  if (stored.status === 'fulfilled') { secrets.value = stored.value || []; loaded.value = true }
  if (saved.status === 'fulfilled') library.value = saved.value || []
  const failed = [stored, saved].find(result => result.status === 'rejected')
  if (failed) error.value = String(failed.reason?.message || failed.reason)
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
  // Opened from a ⋯ menu that has closed since: its button is where the person was.
  const menu = document.querySelector(`[data-project-menu="${CSS.escape(props.project.id)}"]`)
  const usable = opener?.isConnected && opener !== document.body && (opener.checkVisibility?.({ visibilityProperty: true }) ?? true)
  ;(usable ? opener : focusableIn(menu)[0])?.focus()
})

// The state on screen is known to be old: saving it would undo what somebody else did, so the next save loads first.
const outdated = ref(false)

/** Takes over the stored state and lays the person's own changes over it. False when the project is gone. */
async function reload() {
  outdated.value = true
  const now = (await api.listProjects()).find(p => p.id === props.project.id)
  if (!now) return false
  // After the project, so that they have everything it selects: a secret missing here is left out of the next save.
  const [stored, saved] = await Promise.all([api.listSecrets(), api.mcpServers()])
  secrets.value = stored || []
  library.value = saved || []
  const before = new Set([...secretIds(base.value), ...serverIds(base.value)])
  const after = new Set([...secretIds(now), ...serverIds(now)])
  changedElsewhere.value = new Set([...before, ...after].filter(id => before.has(id) !== after.has(id)))
  base.value = now
  secretChoices.value = open(secretIds(now), secretChoices.value)
  serverChoices.value = open(serverIds(now), serverChoices.value)
  outdated.value = false
  return true
}

async function save() {
  if (!outdated.value && !secretsTouched.value && !serversTouched.value && controls.value === null) { emit('close'); return }
  busy.value = true
  error.value = ''
  notice.value = ''
  if (outdated.value) {
    await showCurrent()
    await settle()
    return
  }
  const changes = {}
  if (controls.value !== null) changes.agentControls = controls.value
  // Only ids that are still stored: one removed since the project was loaded would be a 400.
  if (secretsTouched.value) Object.assign(changes, { secretIds: secrets.value.map(s => s.id).filter(id => selected.value.includes(id)),
    secretsVersion: base.value.secretsVersion })
  if (serversTouched.value) Object.assign(changes, { mcpServerIds: chosenServers.value, mcpVersion: base.value.mcpVersion })
  try {
    emit('saved', await api.updateProject(props.project.id, changes))
  } catch (e) {
    error.value = String(e.message || e)
    await recover(e, changes)
  } finally { await settle() }
}

async function settle() {
  busy.value = false
  await nextTick()
  if (document.activeElement === document.body) saveButton.value?.focus()
}

async function showCurrent() {
  try {
    error.value = await reload() ? '' : 'This project was deleted in another window.'
    if (!error.value) notice.value = 'Nothing was saved: this project was changed in another window. The current selection is shown now, with your own changes on top. Check it and save again.'
  } catch { error.value = 'Nothing was saved: this project was changed in another window, and its current state could not be loaded. Save again to retry loading it.' }
}

async function recover(e, changes) {
  if (e.code === 'project_changed') {
    await showCurrent()
  } else if (e.code === 'routine_mcp_pending' || e.code === 'secret_copies_pending') {
    // The selection itself is stored, so its version moved on. The failure stays on screen: it is what to act on.
    unfinished.value = { secrets: 'secretIds' in changes, servers: 'mcpServerIds' in changes }
    try { await reload() } catch { return }
    changedElsewhere.value = new Set()
  }
}
</script>

<template>
  <div class="overlay" data-project-secrets @click.self="!busy && !adding && !addingServer && $emit('close')">
    <div ref="modal" class="modal" tabindex="-1" role="dialog" aria-modal="true" aria-labelledby="project-settings-title">
      <h3 id="project-settings-title">Settings of “{{ project.name }}”</h3>
      <h4>Secrets</h4>
      <p class="note">Sessions in this project, and the child sessions they start in it, receive what is
        allowed here unless a session narrows it. Files reach running sessions within about a minute,
        variables at their next start.</p>
      <ProjectSecretForm v-if="adding" v-model:busy="busy" :project="base" :selected="selected" :secrets="secrets"
        :reload="reload" @library="secrets = $event" @stored="stored" @added="added" @cancel="finishAdding" />
      <McpServerCard v-else-if="addingServer" v-model:busy="busy" :items="library" @stored="serverStored" @done="finishServer" @cancel="finishServer" />
      <template v-else>
        <button v-if="loaded" ref="trigger" data-project-secret-add type="button" :disabled="busy || outdated" @click="adding = true">Add secret</button>
        <p v-if="notice" class="notice" role="status" data-project-changed>{{ notice }}</p>
        <div v-for="secret in secrets" :key="secret.id" class="secret-row">
          <span :id="`project-secret-${secret.id}`" class="name"><code>{{ secret.name }}</code> <small v-if="hasNamesake(secrets, secret)" class="dim" :data-secret-id="secret.id">{{ secret.id }}</small> <span class="kind">{{ deliveryLabel(secret.delivery) }}</span><span v-if="secret.description" class="dim desc">{{ secret.description }}</span>
            <span v-if="changedElsewhere.has(secret.id)" class="elsewhere" data-changed-elsewhere>Changed in another window</span></span>
          <SecretLevels :levels="LEVELS" :model-value="selected.includes(secret.id) ? 'project' : 'none'"
            :labelledby="`project-secret-${secret.id}`" :data-project-secret="secret.id" @update:model-value="choose(secret.id, $event)" />
        </div>
        <SecretConflictNote :secrets="ticked" subject="Every session in this project" />
        <h4>MCP servers</h4>
        <p class="note">Tools and data every session in this project gets, in addition to its own. If a session has
          its own server of the same name, that one is used.</p>
        <p v-if="loaded && !servers.length && !error" class="note" data-project-mcp-empty>No MCP servers saved yet.</p>
        <label v-for="server in servers" :key="server.id" class="server">
          <input type="checkbox" :checked="chosenServers.includes(server.id)" :data-project-mcp="server.id" @change="chooseServer(server.id, $event.target.checked)" />
          <span>{{ server.name }} <small v-if="server.withdrawn" class="dim" data-last-known-name>last known name</small> <span v-if="server.kind" class="kind">{{ mcpBadgeLabel(server) }}</span>
            <span v-if="server.problem" class="problem" :data-project-mcp-problem="server.problem">⚠ Not added to sessions: {{ mcpProblemLabel(server.problem) }}</span>
            <span v-if="changedElsewhere.has(server.id)" class="elsewhere" data-changed-elsewhere>Changed in another window</span></span>
        </label>
        <button v-if="loaded" ref="serverTrigger" type="button" data-project-mcp-add :disabled="busy || outdated" @click="addingServer = true; notice = ''">Add MCP server</button>
        <p class="note applies" data-project-mcp-applies>Applies to sessions of this project at their next start.
          <template v-if="!withdrawing">Running sessions keep their servers.</template><span v-else data-project-mcp-cut-off>{{ MCP_CUT_OFF }}</span></p>
        <h4>Session controls</h4>
        <label class="server">
          <input type="checkbox" data-project-agent-controls :checked="controlsAllowed"
            @change="controls = $event.target.checked === (base.agentControls !== false) ? null : $event.target.checked" />
          <span>Allow agents to pause and resume your sessions in this project</span>
        </label>
        <p class="note">Applies when you save. If you paused a session, only you can allow it to resume.</p>
        <p v-if="error" class="err" role="alert" data-project-secrets-error>{{ error }}</p>
        <div class="row">
          <button ref="saveButton" class="primary" data-project-secrets-save :disabled="busy || !loaded || clash" @click="save">{{ busy ? 'Saving…' : 'Save' }}</button>
          <button @click="$emit('close')">Cancel</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; z-index: 50; display: flex; align-items: flex-start; justify-content: center; overflow-y: auto; padding: 24px; background: var(--overlay); }
.modal { width: 480px; max-width: 100%; padding: 22px; border: 1px solid var(--border-2); border-radius: var(--radius-lg); background: var(--panel); }
h3 { margin: 0 0 6px; font-size: 18px; }
h4 { margin: 18px 0 4px; color: var(--strong); font: 600 15px/1.4 var(--ui); }
.server { display: flex; align-items: center; gap: 10px; min-height: 28px; margin: 4px 0; color: var(--text); font-size: 13px; overflow-wrap: anywhere; cursor: pointer; }
.server:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
.server input { flex: none; width: auto; }
.problem { display: block; color: var(--warn-text, var(--text)); font-size: 12px; }
.applies { margin-top: 8px; }
.elsewhere { display: block; color: var(--warn-text, var(--text)); font-size: 12px; font-weight: 400; }
.notice { margin: 0 0 14px; padding: 8px 10px; border: 1px solid var(--border-2); border-radius: var(--radius); color: var(--text); font-size: 13px; line-height: 1.5; }
.modal:focus { outline: none; }
@media (hover: none), (pointer: coarse), (max-width: 760px) { .server, button { min-height: 44px; } }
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
