<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { notify } from '../lib/toasts.js'
import { api } from '../api.js'
import {
  agentPayload, defaultAgentForm, filterAgentOptions, gitPatIdsChange, gitPatOptions, gitPatSelectionFor,
  mcpBadgeLabel, policyPayload, toolsPlaceholder, commandsPlaceholder
} from '../lib/agent.js'
import { autoDeleteForm, autoDeletePayload } from '../lib/expiry.js'
import AgentDecisionCard from './AgentDecisionCard.vue'
import AutoDeleteCard from './AutoDeleteCard.vue'
import GitPatPicker from './GitPatPicker.vue'
import SecretGrantsPicker from './SecretGrantsPicker.vue'
import SecretConflictNote from './SecretConflictNote.vue'
import { secretIdsChange, secretOptions, secretSelectionFor, chosenSecrets, secretConflicts } from '../lib/secrets.js'
import SystemPromptField from './SystemPromptField.vue'
import { systemPromptError } from '../lib/new-task.js'
import SessionResourceFields from './SessionResourceFields.vue'
import { resourceForm, resourcePayload } from '../lib/resources.js'
import { formatNextRun } from '../lib/schedule.js'

const props = defineProps({ session: Object, projects: Array, embedded: { type: Boolean, default: false } })
const emit = defineEmits(['close', 'duplicated'])
const title = ref('')
const autoDelete = ref(autoDeleteForm(null))
const resources = ref(resourceForm(null))
const scheduled = computed(() => props.session.mode === 'Scheduled')
const projectId = ref('')
const systemPrompt = ref('')
const task = ref('')
const includeMcp = ref(true)
const agentForm = ref({})
const advOpen = ref(false)
const credentialStatus = ref({})
const providerAccounts = ref({})
// The source's PAT selection, editable; unchanged means the backend copies it (null).
const gitPats = computed(() => gitPatOptions(credentialStatus.value))
const selectedGitPats = ref([])
watch([gitPats, () => props.session.id], ([options]) => {
  selectedGitPats.value = gitPatSelectionFor(props.session.gitPatIds, options)
})
const allowedAgents = ref([])
const agentChoices = computed(() => filterAgentOptions(allowedAgents.value, { include: props.session?.agent }))
// Saved MCP servers; selection overrides the copied list independently of includeMcp.
const savedMcpServers = ref([])
const selectedMcpIds = ref([])
const busy = ref(false); const error = ref('')
const automated = computed(() => props.session.mode !== 'Interactive')
// An unattended copy starts on its task; the hub refuses one without, so the button says it first.
const taskMissing = computed(() => automated.value && !task.value.trim())
// What the copy does with the task, which differs by mode (#728 review): a scheduled copy is a second
// recurring session, an autonomous one starts working the moment it is created.
const taskHint = computed(() => {
  if (taskMissing.value) return 'The copy needs a task: it runs without anyone there to ask.'
  if (scheduled.value) return `The copy is a second recurring session: it runs this task on the same schedule${
    props.session.nextRunAt ? `, next ${formatNextRun(props.session.nextRunAt, props.session.timeZone)}` : ''}.`
  if (automated.value) return 'The copy starts working on this task as soon as you duplicate.'
  return 'Sent as the first message when the copy starts; leave empty for none.'
})
function reset(session) {
  title.value = `Copy of ${session.title}`
  projectId.value = session.projectId || ''
  systemPrompt.value = session.systemPrompt || ''
  task.value = session.prompt || ''
  includeMcp.value = true
  agentForm.value = { ...defaultAgentForm(session), credentialId: session.credentialId || '' }
  autoDelete.value = autoDeleteForm(session)
  resources.value = resourceForm(session)
  selectedMcpIds.value = [...(session.mcpServerIds || [])]
  advOpen.value = false
  busy.value = false
  error.value = ''
}
reset(props.session)
watch(() => props.session.id, () => reset(props.session))
// The source's secret selection, as far as the copy's project allows it. Without a change the backend
// copies the source's list within the same project and follows the new project otherwise, so that is
// the baseline a change is measured against (docs/session-secrets.md).
const storedSecrets = ref([])
const selectedProject = computed(() => (props.projects || []).find(project => project.id === projectId.value) || null)
const secrets = computed(() => secretOptions(storedSecrets.value, selectedProject.value))
const copiedSecretIds = computed(() => (projectId.value || '') === (props.session.projectId || '') ? props.session.secretIds : null)
const selectedGrants = ref([])
const selectedSecrets = ref([])
// Refused by the hub too; disabling the button keeps the owner from finding out only afterwards (#253).
const chosen = computed(() => chosenSecrets(storedSecrets.value, selectedSecrets.value, selectedGrants.value))
const secretClash = computed(() => secretConflicts(chosen.value).length > 0)
watch([secrets, copiedSecretIds], ([options, copied]) => {
  selectedSecrets.value = secretSelectionFor(copied, options, !!selectedProject.value)
}, { immediate: true })
onMounted(async () => {
  try { credentialStatus.value = await api.getCredentialStatus() } catch { /* advisory only */ }
  try { providerAccounts.value = (await api.listProviderAccounts()) || {} } catch { /* one login needs no choice */ }
  try {
    const allowed = await api.getAllowedAgents()
    allowedAgents.value = allowed?.agents || []
  } catch { /* keep unrestricted catalog */ }
  try { savedMcpServers.value = await api.mcpServers() } catch { /* library is optional */ }
  try { storedSecrets.value = (await api.listSecrets()) || [] } catch { /* older backend: no secrets */ }
})
function chooseAgent(agent) {
  if (agent !== agentForm.value.agent) agentForm.value.modelName = ''
  agentForm.value.agent = agent
}
async function submit() {
  error.value = systemPromptError(systemPrompt.value)
  if (error.value) return
  busy.value = true
  try {
    const copy = await api.duplicateSession(props.session.id, {
      ...(props.session.modelEffort ? { copyModelEffort: true } : {}),
      title: title.value.trim() || `Copy of ${props.session.title}`,
      projectId: projectId.value || null,
      // Always sent, so a prompt cleared in the dialog is dropped rather than copied back in.
      systemPrompt: systemPrompt.value,
      // Prefilled from the source and always sent (#724): the copy is where a schedule's task and
      // everything Edit cannot change are set anew. Blank gives an interactive copy no first message.
      prompt: task.value,
      includeMcp: includeMcp.value,   // inline JSON config copy only
      mcpServerIds: selectedMcpIds.value,
      ...agentPayload(agentForm.value),
      // Null lets the backend carry the source's account over (while the agent stays the same).
      credentialId: agentForm.value.credentialId || null,
      policy: policyPayload(agentForm.value),
      // Always sent, prefilled from the source: 0 means a copy without a deadline, so a setting
      // cleared in the dialog is dropped rather than copied back in (null would copy it).
      ...autoDeletePayload(autoDelete.value, { off: 0 }),
      // Prefilled from the source; an emptied limit gives the copy the instance default.
      ...resourcePayload(resources.value),
      // Omitted when unchanged, so the backend copies the source's selection.
      ...gitPatIdsChange(selectedGitPats.value, gitPats.value, props.session.gitPatIds),
      secretGrants: selectedGrants.value,
      ...secretIdsChange(selectedSecrets.value, secrets.value, !!selectedProject.value, copiedSecretIds.value)
    })
    if (props.session.modelEffort && !copy.modelEffort)
      notify({ kind: 'info', text: 'The copy uses the default thinking level. The model or account changed, or the saved level is no longer listed.' })
    emit('duplicated', copy)
  }
  catch (e) { error.value = String(e.message || e) } finally { busy.value = false }
}
</script>
<template>
  <div :class="embedded ? 'embed' : 'overlay'" @click.self="embedded || $emit('close')"><div :class="embedded ? 'embed-inner' : 'modal'">
    <h3 class="form-title">Duplicate session</h3>
    <p class="note">Copies the configuration of “{{ session.title }}” into an independent new session — without conversation history, artifacts, or sharing settings.</p>
    <div class="card sect">
      <div class="field"><label>Title</label><input v-model="title" /></div>
      <div class="field"><label>Project</label><select v-model="projectId"><option value="">No project</option><option v-for="project in projects" :key="project.id" :value="project.id">{{ project.name }}</option></select></div>
      <SecretGrantsPicker v-model="selectedGrants" v-model:selected="selectedSecrets" :selectable="secrets.map(s => s.id)"
        :in-project="!!selectedProject" :options="storedSecrets" />
      <SecretConflictNote :secrets="chosen" />
      <div class="field">
        <label for="duplicate-task">Task <span class="dim">— {{ automated ? 'what should the agent do?' : 'optional first message' }}</span></label>
        <textarea id="duplicate-task" v-model="task" class="task" data-duplicate-task :required="automated" :aria-invalid="taskMissing ? 'true' : null"
          aria-describedby="duplicate-task-hint"></textarea>
        <small id="duplicate-task-hint" class="hint" :class="{ warn: taskMissing }" data-duplicate-task-hint
          :data-duplicate-task-missing="taskMissing ? '' : null">{{ taskHint }}</small>
      </div>
      <SystemPromptField v-model="systemPrompt" />
      <label class="check"><input v-model="includeMcp" type="checkbox" /> <span>Include MCP configuration <span class="dim">— inline JSON config</span></span></label>
      <div v-if="savedMcpServers.length" class="field mcp-field" data-mcp-picker>
        <label>Saved MCP servers <span class="dim">— from your library</span></label>
        <label v-for="s in savedMcpServers" :key="s.id" class="check mcp-pick">
          <input type="checkbox" :value="s.id" v-model="selectedMcpIds" data-mcp-option />
          <span>{{ s.name }} <span class="mcp-badge" :data-mcp-badge="s.id">{{ mcpBadgeLabel(s) }}</span></span>
        </label>
      </div>
    </div>
    <AgentDecisionCard :agent="agentForm.agent" @update:agent="chooseAgent" v-model:auth-mode="agentForm.authMode"
      v-model:open-claw-api-key-source="agentForm.openClawApiKeySource" v-model:credential-id="agentForm.credentialId"
      v-model:model-name="agentForm.modelName" v-model:model-endpoint-url="agentForm.modelEndpointUrl"
      :accounts="providerAccounts" :mode="session.mode"
      :legacy-auth-mode="session.authMode" :credential-status="credentialStatus" :options="agentChoices" />
    <div v-if="gitPats.length" class="card sect">
      <GitPatPicker v-model="selectedGitPats" :options="gitPats" />
    </div>
    <AutoDeleteCard v-model="autoDelete" :scheduled="scheduled" />
    <div class="card sect">
      <label>Resources</label>
      <SessionResourceFields v-model="resources" />
    </div>
    <div v-if="automated" class="card adv">
      <button type="button" class="adv-head" data-advanced :aria-expanded="advOpen" @click="advOpen = !advOpen">
        <span><b>Advanced</b><span class="adv-sub">automation policy</span></span><span>{{ advOpen ? '▾' : '▸' }}</span>
      </button>
      <div v-if="advOpen" class="adv-body">
        <p class="policy-note">Automation is default-deny. Add one entry per line; empty fields allow nothing.</p>
        <p v-if="agentForm.agent === 'Claude'" class="policy-note" data-claude-command-semantics>
          Claude shell entries become exact native Bash rules; metacharacters, globs, and compound commands are rejected. Deliberate native Bash(...) patterns belong under built-in tools.
        </p>
        <div class="field"><label>Built-in tools and patterns</label><textarea v-model="agentForm.allowedToolsRaw" data-policy="allowedTools" :placeholder="toolsPlaceholder(agentForm.agent)" /></div>
        <div class="field"><label>Full MCP tool names and patterns</label><textarea v-model="agentForm.allowedMcpToolsRaw" data-policy="allowedMcpTools" placeholder="mcp__docs__search\nmcp__git__*" /></div>
        <div class="field" v-if="agentForm.agent !== 'Cursor'"><label>{{ agentForm.agent === 'Claude' ? 'Exact shell commands' : 'Shell command prefixes' }}</label><textarea v-model="agentForm.allowedCommandsRaw" data-policy="allowedCommands" :placeholder="commandsPlaceholder(agentForm.agent)" /></div>
      </div>
    </div>
    <p v-if="error" class="err">{{ error }}</p>
    <div class="row"><button class="primary" data-submit :disabled="busy || secretClash || taskMissing" @click="submit">{{ busy ? 'Duplicating…' : 'Duplicate' }}</button><button @click="$emit('close')">Cancel</button></div>
  </div></div>
</template>
<style scoped>
.overlay { position: fixed; inset: 0; z-index: 50; display: flex; align-items: flex-start; justify-content: center; overflow-y: auto; padding: 24px; background: var(--overlay); }
.modal { width: 520px; max-width: 100%; padding: 22px; border: 1px solid var(--border-2); border-radius: var(--radius-lg); background: var(--panel); }
.embed-inner { max-width: 680px; }
.form-title { font-size: 20px; margin: 0 0 6px; }
.note { margin: 0 0 16px; color: var(--muted-2); font-size: 12px; line-height: 1.5; }
.sect { padding: 18px 20px; margin-bottom: 16px; }
.adv { overflow: hidden; margin-bottom: 16px; }
.adv-head { width: 100%; display: flex; align-items: center; justify-content: space-between; padding: 14px 20px; border: none; border-radius: 0; background: none; color: var(--text); }
.adv-head:hover { background: var(--hover); }
.adv-sub { margin-left: 10px; color: var(--faint); font-size: 12px; font-weight: 400; }
.adv-body { padding: 14px 20px 6px; border-top: 1px solid var(--border); }
.policy-note { margin: 0 0 12px; color: var(--muted-2); font-size: 12px; line-height: 1.5; }
.check { display: flex; gap: 10px; align-items: center; font-size: 13px; color: var(--text); cursor: pointer; margin: 0; }
.check input { width: auto; }
.dim { color: var(--faint); font-weight: 400; }
.task { font-family: var(--ui); font-size: 14px; min-height: 90px; }
.hint { display: block; margin-top: 6px; color: var(--muted-3); font-size: 12px; }
.hint.warn { color: var(--warn); }
.mcp-field { margin: 14px 0 0; }
.mcp-pick { margin: 0 0 6px; }
.mcp-badge { display: inline-block; margin-left: 6px; padding: 1px 6px; border: 1px solid var(--border-2); border-radius: 4px; color: var(--muted-3); font-size: 11px; font-weight: 700; }
/* Sticky like Edit session's footer (#684): the task field made the form longer, and Duplicate
   was below the fold on a phone. */
.row { position: sticky; bottom: 0; display: flex; gap: 10px; padding: 8px 0; border-top: 1px solid var(--border); background: var(--bg); }
/* Touch sizing as in Edit session (#728 review): title, project and the MCP checkbox row were
   30-38 px on a phone. Tab-focus stays above the sticky footer. */
@media (pointer: coarse), (max-width: 760px) {
  .embed-inner :deep(:is(button, select, input:not([type="checkbox"]):not([type="radio"]))), .row button { min-height: 44px; }
  .embed-inner .check { min-height: 44px; }
}
.embed-inner :deep(:is(input, select, textarea, button, summary)), .modal :deep(:is(input, select, textarea, button, summary)) { scroll-margin-bottom: 72px; }
.err { color: var(--danger); font: 12px var(--mono); }
@media (max-width: 600px) { .row { flex-wrap: wrap; } }
</style>
