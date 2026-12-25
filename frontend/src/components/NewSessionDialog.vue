<script setup>
import CommitTrailer from "./CommitTrailer.vue"
import { browserZone } from '../lib/schedule.js'
import ScheduleFields from './ScheduleFields.vue'
import { ref, computed, onMounted, watch, nextTick } from 'vue'
import { api } from '../api.js'
import { config } from '../auth.js'
import { runtimeAllows, runtimeName } from '../lib/runtime.js'
import {
  agentPayload, buildEphemeralApiSources, defaultAgentForm, defaultPolicy, ephemeralNameFromUrl,
  filterAgentOptions, gitPatIdsPayload, gitPatOptions, gitPatSelectionFor, mcpBadgeLabel, policyFromForm,
  policyPayload, toolsPlaceholder, commandsPlaceholder, authOptions, credentialReadiness
} from '../lib/agent.js'
import { autoDeleteForm, autoDeletePayload } from '../lib/expiry.js'
import DeveloperSettings from './DeveloperSettings.vue'
import RepoPicker from './RepoPicker.vue'
import GitPatPicker from './GitPatPicker.vue'
import InlineSecret from './InlineSecret.vue'
import { useInlineSecret } from '../lib/inline-secret.js'
import SecretGrantsPicker from './SecretGrantsPicker.vue'
import SecretConflictNote from './SecretConflictNote.vue'
import { secretIdsPayload, secretOptions, chosenSecrets, secretConflicts } from '../lib/secrets.js'
import AgentDecisionCard from './AgentDecisionCard.vue'
import { preferredUi, UI_OPTIONS } from '../lib/ui-preference.js'
import AutoDeleteCard from './AutoDeleteCard.vue'
import SystemPromptField from './SystemPromptField.vue'
import SessionResourceFields from './SessionResourceFields.vue'
import { resourceForm, resourcePayload } from '../lib/resources.js'
import { placeholdersIn } from '../lib/onboarding.js'

const emit = defineEmits(['project-updated', 'close', 'created'])
// initialPrompt/initialMode/initialSchedule/initialTitle/initialScheduleHint: a task handed over by the getting-started guide (#692, #700).
const props = defineProps({ initialProjectId: { type: String, default: '' }, embedded: { type: Boolean, default: false }, projects: { type: Array, default: () => [] }, initialPrompt: { type: String, default: '' }, initialMode: { type: String, default: '' }, initialSchedule: { type: String, default: '' }, initialTitle: { type: String, default: '' }, initialScheduleHint: { type: String, default: '' } })

const MODES = [
  { key: 'Interactive', hint: 'watch & reply' },
  { key: 'Autonomous', hint: 'works through a prompt on its own' },
  { key: 'Scheduled', hint: 'runs on a schedule' }
]
const modes = MODES.filter(mode => runtimeAllows(config, mode.key.toLowerCase()))
const repos = ref([])
const developer = ref(null)
const connected = ref(false)
const credentialStatus = ref({})
// Stored provider logins per agent, shown in the card from the first one.
const providerAccounts = ref({})
// Stored git PATs; all ticked by default, which sends null = "every token, as before".
const gitPats = computed(() => gitPatOptions(credentialStatus.value))
const selectedGitPats = ref([])
watch(gitPats, options => { selectedGitPats.value = gitPatSelectionFor(null, options) })
const agentChoices = ref(filterAgentOptions([]))
// Saved MCP servers from the personal library (own + org + shared with me).
const savedMcpServers = ref([])
const selectedMcpIds = ref([])
const ephemeralUrl = ref('')
const ephemeralName = ref('')
const ephemeralSaveToLibrary = ref(false)
const form = ref({
  title: props.initialTitle,
  description: '',
  mode: props.initialMode === 'Scheduled' && runtimeAllows(config, 'scheduled') ? 'Scheduled' : 'Interactive',
  uiMode: preferredUi(),
  prompt: props.initialPrompt,
  systemPrompt: '',
  timeZone: browserZone(),
  schedule: props.initialSchedule || '0 6 * * 1-5',
  projectId: props.initialProjectId,
  mcpConfigJson: '',
  ...defaultAgentForm(),
  credentialId: '',
  image: '',
  commitTrailer: null,
  runAsRoot: false,
  autoApprove: false
})
const newProjectName = ref('')
const createdProjects = ref([])
const projectNotice = ref('')
const allProjects = computed(() => [...props.projects, ...createdProjects.value.filter(p => !props.projects.some(existing => existing.id === p.id))])
const creatingProject = computed(() => form.value.projectId === '__new__')
const resources = ref(resourceForm(null))
const autoDelete = ref(autoDeleteForm(null))
// Stored secrets; the options follow the chosen project (docs/session-secrets.md).
const storedSecrets = ref([])
const selectedProject = computed(() => allProjects.value.find(project => project.id === form.value.projectId) || (creatingProject.value ? { secretIds: [] } : null))
const secrets = computed(() => secretOptions(storedSecrets.value, selectedProject.value))
const selectedGrants = ref([])
const selectedSecrets = ref([])
// Refused by the hub too; disabling the button keeps the owner from finding out only afterwards (#253).
const chosen = computed(() => chosenSecrets(storedSecrets.value, selectedSecrets.value, selectedGrants.value))
const secretClash = computed(() => secretConflicts(chosen.value).length > 0)
const { secretOpen, secretsLoaded, secretCreated } = useInlineSecret(
  selectedProject, storedSecrets, secrets, selectedSecrets, selectedGrants, () => null, emit)

const busy = ref(false)
const error = ref('')
const needsPrompt = computed(() => form.value.mode !== 'Interactive')
const needsSchedule = computed(() => form.value.mode === 'Scheduled')
// A scheduled session can only count from its start; the card disables the other basis, and
// the value follows so the backend is never sent a combination it refuses.
watch(needsSchedule, scheduled => { if (scheduled) autoDelete.value = { ...autoDelete.value, from: 'start' } })
const modeHint = computed(() => MODES.find(m => m.key === form.value.mode)?.hint)
const isInteractiveWorkspace = computed(() => form.value.mode === 'Interactive' && form.value.uiMode === 'workspace')
const uiHint = computed(() => UI_OPTIONS.find(u => u.key === form.value.uiMode)?.hint)

const loadingDefaults = ref(true)
onMounted(async () => {
  try { form.value.autoApprove = (await api.sessionDefaults()).autoApprove === true }
  catch { /* If the default is unavailable, show and submit an explicit opt-out. */ }
  finally { loadingDefaults.value = false }
})

onMounted(async () => {
  try { credentialStatus.value = await api.getCredentialStatus(); statusKnown.value = true } catch { /* readiness stays advisory */ }
  try { providerAccounts.value = (await api.listProviderAccounts()) || {} } catch { /* one login needs no choice */ }
  try {
    const allowed = await api.getAllowedAgents()
    agentChoices.value = allowed?.agents?.length === 0 && config.runtime ? [] : filterAgentOptions(allowed?.agents)
    if (!agentChoices.value.some(option => option.value === form.value.agent) && agentChoices.value[0]) {
      form.value.agent = agentChoices.value[0].value
    }
  } catch { /* keep full catalog if the allowlist endpoint is unavailable */ }
  try { savedMcpServers.value = await api.mcpServers() } catch { /* library is optional */ }
  try {
    storedSecrets.value = (await api.listSecrets()) || []
    secretsLoaded.value = true
  } catch { /* older backend: no secrets */ }
})

watch(ephemeralUrl, (url) => {
  ephemeralName.value = String(url || '').trim() ? ephemeralNameFromUrl(url) : ''
})

watch(() => form.value.agent, (agent, previousAgent) => {
  // Use policyFromForm (not policyPayload) so Cursor's empty-commands submit rule
  // does not treat prior-agent defaults as user-edited.
  const previousDefaults = defaultPolicy(previousAgent)
  const current = policyFromForm(form.value)
  if (JSON.stringify(current) !== JSON.stringify(previousDefaults)) return
  const next = defaultPolicy(agent)
  form.value.allowedToolsRaw = next.allowedTools.join('\n')
  form.value.allowedMcpToolsRaw = next.allowedMcpTools.join('\n')
  form.value.allowedCommandsRaw = next.allowedCommands.join('\n')
})

// A run nobody watches cannot sign in: the backend fails an Autonomous or Scheduled session
// whose billing source has no stored login or key the moment it is created (#700, seen on the
// rig). Known before the request, so say it here, name a saved source that would work, and leave
// switching the billing to the person.
const statusKnown = ref(false)
const readiness = computed(() => credentialReadiness(form.value.agent, form.value.authMode, form.value.mode, credentialStatus.value, form.value.openClawApiKeySource))
const unattendedBlocked = computed(() => statusKnown.value && form.value.mode !== 'Interactive' && !readiness.value.ready)
const readyAlternative = computed(() => authOptions(form.value.agent)
  .filter(o => o.value !== form.value.authMode && o.value !== 'CustomEndpoint')
  .find(o => credentialReadiness(form.value.agent, o.value, form.value.mode, credentialStatus.value, form.value.openClawApiKeySource).ready) || null)
function sourceName(option) { return option.value === 'Subscription' ? 'plan sign-in' : option.label }

// The guide's tasks come with [placeholders]. The cursor starts on the first one, and starting
// with any left is refused for a schedule (it would run every time on "[product]") and asked
// once for an interactive session, where the agent can still ask what was meant.
const taskBox = ref(null)
const placeholders = computed(() => props.initialPrompt ? placeholdersIn(form.value.prompt) : [])
const placeholderConfirmed = ref(false)
watch(() => form.value.prompt, () => { placeholderConfirmed.value = false })
onMounted(async () => {
  if (!placeholdersIn(props.initialPrompt).length) return
  await nextTick()
  const box = taskBox.value
  if (!box) return
  const first = form.value.prompt.indexOf(placeholdersIn(form.value.prompt)[0])
  box.focus()
  box.setSelectionRange(first, first + placeholdersIn(form.value.prompt)[0].length)
})

async function submit() {
  error.value = ''
  if (unattendedBlocked.value) {
    error.value = `${readiness.value.text}${readyAlternative.value ? ` Your saved ${sourceName(readyAlternative.value)} would work: choose it under the agent’s billing.` : ''}`
    return
  }
  if (placeholders.value.length && (form.value.mode !== 'Interactive' || !placeholderConfirmed.value)) {
    if (form.value.mode === 'Interactive') placeholderConfirmed.value = true
    error.value = form.value.mode === 'Interactive'
      ? `Still to fill in: ${placeholders.value.join(', ')}. Replace them, or press Start session again to let the agent ask you.`
      : `Still to fill in: ${placeholders.value.join(', ')}. A scheduled run would use them as they are — replace them first.`
    taskBox.value?.focus()
    return
  }
  if (form.value.mcpConfigJson.trim()) {
    try { JSON.parse(form.value.mcpConfigJson) }
    catch { error.value = 'MCP config is not valid JSON.'; developer.value?.reveal(error.value); return }
  }
  if (creatingProject.value && (!newProjectName.value.trim() || newProjectName.value.trim().length > 80)) {
    error.value = 'Invalid project name or color.'
    return
  }
  busy.value = true
  try {
    if (creatingProject.value) {
      const project = await api.createProject({ name: newProjectName.value.trim(), color: null })
      createdProjects.value.push(project)
      await nextTick()
      form.value.projectId = project.id
      projectNotice.value = 'Project “' + project.name + '” was created. It stays saved if the session cannot start; retry using this selected project.'
    }
    const session = await api.createSession({
      title: form.value.title || 'Session',
      description: form.value.description.trim() || null,
      mode: form.value.mode,
      // The runtime transport, not the surface: always the PTY. Chat mode ran Claude headless,
      // which took the CLI's own /login and menus and the Terminal tab with it (#114); the
      // preference only picks the view that opens first.
      uiMode: 'terminal',
      ...agentPayload(form.value),
      // Null = the default account, resolved at each start; an id pins the session to that login.
      credentialId: form.value.credentialId || null,
      repos: repos.value,
      gitPatIds: gitPatIdsPayload(selectedGitPats.value, gitPats.value),
      secretGrants: selectedGrants.value,
      secretIds: secretIdsPayload(selectedSecrets.value, secrets.value, !!selectedProject.value),
      prompt: form.value.prompt || null,
      systemPrompt: form.value.systemPrompt.trim() || null,
      timeZone: needsSchedule.value ? form.value.timeZone : null,
      schedule: needsSchedule.value ? form.value.schedule : null,
      projectId: form.value.projectId || null,
      mcpConfigJson: form.value.mcpConfigJson || null,
      mcpServerIds: selectedMcpIds.value,
      ephemeralApiSources: buildEphemeralApiSources({
        url: ephemeralUrl.value,
        name: ephemeralName.value,
        saveToLibrary: ephemeralSaveToLibrary.value
      }),
      policy: policyPayload(form.value),
      image: runtimeAllows(config, 'customImages') ? form.value.image.trim() || null : null,
      commitTrailer: form.value.commitTrailer,
      runAsRoot: runtimeAllows(config, 'rootSessions') && form.value.runAsRoot,
      autoApprove: form.value.autoApprove,
      ...resourcePayload(resources.value),
      ...autoDeletePayload(autoDelete.value)
    })
    emit('created', session, form.value.uiMode)
  } catch (e) {
    error.value = String(e.message || e)
    developer.value?.reveal(error.value)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div :class="embedded ? 'embed' : 'overlay'" @click.self="embedded || $emit('close')">
    <div :class="embedded ? 'embed-inner' : 'modal'">
      <h3 class="form-title">New session</h3>
      <p v-if="config.runtime" class="hint" data-runtime>Execution runtime: <strong>{{ runtimeName(config.runtime) }}</strong></p>
      <h4 class="general">General</h4>

      <div class="card sect">
        <div class="field">
          <label>Title</label>
          <input v-model="form.title" placeholder="e.g. Resolve ticket OPS-1423" />
        </div>
        <div class="field">
          <label>Description <span class="dim">— what is this agent for? Shown to the other agents of the project.</span></label>
          <input v-model="form.description" data-description maxlength="500" placeholder="e.g. Reviews merge requests and hands findings to the coder" />
        </div>
        <div class="field">
          <label>Mode</label>
          <div class="chips-box">
            <button v-for="m in modes" :key="m.key" type="button" class="chip" :class="{ on: form.mode === m.key }"
              :aria-pressed="form.mode === m.key" data-mode-option @click="form.mode = m.key">{{ m.key }}</button>
          </div>
          <small class="hint">{{ modeHint }}</small>
        </div>
        <p v-if="!agentChoices.length" class="warn">No agent images are available for this account on the active runtime.</p>
        <AgentDecisionCard v-else v-model:agent="form.agent" v-model:auth-mode="form.authMode"
          v-model:open-claw-api-key-source="form.openClawApiKeySource" v-model:credential-id="form.credentialId"
          v-model:model-endpoint-url="form.modelEndpointUrl" v-model:model-name="form.modelName"
          :accounts="providerAccounts"
          :mode="form.mode" :credential-status="credentialStatus" :options="agentChoices" />
        <div class="field">
          <label>Interface</label>
          <div class="chips-box">
            <button v-for="u in UI_OPTIONS" :key="u.key" type="button" class="chip" :class="{ on: form.uiMode === u.key }"
              :aria-pressed="form.uiMode === u.key" data-ui-mode-option @click="form.uiMode = u.key">{{ u.label }}</button>
          </div>
          <small class="hint">{{ uiHint }}</small>
        </div>
        <ScheduleFields v-if="needsSchedule" v-model:schedule="form.schedule" v-model:time-zone="form.timeZone">
          <small v-if="initialScheduleHint && form.schedule === initialSchedule && form.timeZone === browserZone()" class="hint" data-new-schedule-local>{{ initialScheduleHint }}</small>
        </ScheduleFields>
        <p v-if="unattendedBlocked" class="warn unattended" data-new-unattended-login>{{ readiness.text }}<template v-if="readyAlternative"> Your saved {{ sourceName(readyAlternative) }} would work: choose it under the agent’s billing.</template></p>
        <div class="field" v-if="needsPrompt || isInteractiveWorkspace">
          <label>Task <span class="dim">— {{ isInteractiveWorkspace ? 'optional first message' : 'what should the agent do?' }}</span></label>
          <small v-if="placeholders.length" class="hint" data-new-placeholders>Replace the parts in [brackets]: {{ placeholders.join(', ') }}</small>
          <textarea ref="taskBox" v-model="form.prompt" class="task" data-new-task placeholder="Describe the task in plain language — the agent figures out the rest."></textarea>
        </div>
        <SystemPromptField v-model="form.systemPrompt" />
        <div class="field last">
          <label>Project</label>
          <select v-model="form.projectId" aria-label="Project" :disabled="busy || secretOpen"><option value="">No project</option><option v-for="project in allProjects" :key="project.id" :value="project.id">{{ project.name }}</option><option value="__new__">New project…</option></select>
        </div>
        <div v-if="creatingProject" class="field">
          <label for="new-project-name">Project name</label>
          <input id="new-project-name" v-model="newProjectName" maxlength="80" :disabled="busy" />
          <small class="hint">No project secrets are selected initially. You can configure them in Projects.</small>
        </div>
        <InlineSecret v-if="secretsLoaded" v-model:open="secretOpen"
          :project="selectedProject" :chosen="chosen" :disabled="busy" @created="secretCreated" />
        <SecretGrantsPicker v-model="selectedGrants" v-model:selected="selectedSecrets" :selectable="secrets.map(s => s.id)"
          :in-project="!!selectedProject" :options="storedSecrets" />
        <SecretConflictNote :secrets="chosen" />
      </div>

      <div class="card sect">
        <label class="check">
          <input type="checkbox" v-model="form.autoApprove" :disabled="loadingDefaults" data-new-auto-approve />
          <span><b>Auto approve</b> — run tools without asking. Recommended only for non-root containers.</span>
        </label>
        <p v-if="runtimeAllows(config, 'rootSessions') && form.autoApprove && form.runAsRoot" class="warn">
          Auto approve with <b>Run as root</b> lets the agent run any command as root in this
          container, unattended. Only do this for a container you would hand over anyway.
        </p>
      </div>

      <AutoDeleteCard v-model="autoDelete" :scheduled="needsSchedule" />

      <DeveloperSettings ref="developer" :connected="connected">
        <div class="card sect">
          <CommitTrailer v-model="form.commitTrailer" />
        </div>
        <div class="card sect">
          <label>Repositories <span class="dim">— optional, pick one or more</span></label>
          <RepoPicker v-model="repos" @connected="connected = $event" />
          <GitPatPicker v-model="selectedGitPats" :options="gitPats" />
        </div>
        <div class="card sect">
          <div v-if="needsPrompt" class="policy-block">
            <p class="policy-note">Automation is default-deny. Add one entry per line; empty fields allow nothing in that category.</p>
            <p v-if="form.agent === 'Claude'" class="policy-note" data-claude-command-semantics>
              Claude shell entries become exact native Bash rules; metacharacters, globs, and compound commands are rejected. Deliberate native Bash(...) patterns belong under built-in tools.
            </p>
            <div class="field">
              <label>Built-in tools and patterns</label>
              <textarea v-model="form.allowedToolsRaw" data-policy="allowedTools" :placeholder="toolsPlaceholder(form.agent)" />
            </div>
            <div class="field">
              <label>Full MCP tool names and patterns</label>
              <textarea v-model="form.allowedMcpToolsRaw" data-policy="allowedMcpTools" placeholder="mcp__docs__search\nmcp__git__*" />
            </div>
            <div class="field" v-if="form.agent !== 'Cursor'">
              <label>{{ form.agent === 'Claude' ? 'Exact shell commands' : 'Shell command prefixes' }}</label>
              <textarea v-model="form.allowedCommandsRaw" data-policy="allowedCommands" :placeholder="commandsPlaceholder(form.agent)" />
            </div>
          </div>
          <div v-if="savedMcpServers.length" class="field" data-mcp-picker>
            <label>Saved MCP servers <span class="dim">— from your library</span></label>
            <label v-for="s in savedMcpServers" :key="s.id" class="check mcp-pick">
              <input type="checkbox" :value="s.id" v-model="selectedMcpIds" data-mcp-option />
              <span>{{ s.name }} <span class="mcp-badge" :data-mcp-badge="s.id">{{ mcpBadgeLabel(s) }}</span></span>
            </label>
          </div>
          <div class="field" data-ephemeral-api>
            <label>API URL <span class="dim">— OpenAPI/GraphQL for this session</span></label>
            <input v-model="ephemeralUrl" data-ephemeral-url class="mono" placeholder="https://…/openapi.json" />
            <div class="ephemeral-row">
              <input v-model="ephemeralName" data-ephemeral-name placeholder="name" />
              <label class="check ephemeral-save">
                <input type="checkbox" v-model="ephemeralSaveToLibrary" data-ephemeral-save />
                <span>Save to my library</span>
              </label>
            </div>
          </div>
          <div class="field">
            <label>Extra tools <span class="dim">— MCP servers the agent can use (.mcp.json)</span></label>
            <textarea data-mcp-config v-model="form.mcpConfigJson" placeholder='{ "mcpServers": { "docs": { "url": "https://mcp.example.com/sse" } } }'></textarea>
          </div>
          <div v-if="runtimeAllows(config, 'customImages')" class="field"><label>Container image</label><input data-image v-model="form.image" class="mono" placeholder="default agent image" /></div>
          <SessionResourceFields v-model="resources" />
          <label v-if="runtimeAllows(config, 'rootSessions')" class="check">
            <input data-root type="checkbox" v-model="form.runAsRoot" />
            <span><b>Run as root</b> — only if the task needs system packages (apt, npm&nbsp;-g, …)</span>
          </label>
        </div>
      </DeveloperSettings>

      <p v-if="projectNotice" role="status" data-project-notice>{{ projectNotice }}</p>
      <p v-if="error" class="err" role="alert">{{ error }}</p>

      <div class="row">
        <button class="primary" data-submit :disabled="!agentChoices.length || loadingDefaults || busy || secretOpen || secretClash" @click="submit">{{ busy ? 'Starting…' : 'Start session' }}</button>
        <button @click="$emit('close')">Cancel</button>
        <span class="dim note-inline">The selected agent and terminal tools are set up automatically.</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: var(--overlay); display: flex; align-items: flex-start; justify-content: center; padding: 24px; overflow-y: auto; z-index: 50; }
.modal { width: 680px; max-width: 100%; background: var(--panel); border: 1px solid var(--border-2); border-radius: var(--radius-lg); padding: 22px; }
.embed-inner { max-width: 720px; }
.general { margin: 0 0 16px; }
.form-title { font-size: 20px; margin: 0 0 16px; }
.sect { padding: 18px 20px; margin-bottom: 16px; }
.field.last { margin-bottom: 0; }
.chips-box { display: inline-flex; gap: 2px; background: var(--input); border: 1px solid var(--border-2); border-radius: var(--radius); padding: 3px; }
.chip { font-size: 12px; font-weight: 700; padding: 6px 14px; border-radius: 8px; border: none; background: none; color: var(--muted-3); }
.chip:hover { color: var(--text); background: none; }
.chip.on { background: var(--border-2); color: var(--strong); }
.unattended { margin: 0 0 14px; }
/* Touch targets are 44 px (#654); the drawn chip grows rather than an invisible area, because the
   chips sit edge to edge in their box. */
@media (pointer: coarse), (max-width: 760px) {
  .chip { min-height: 44px; }
  /* The same for every control of the form, the agent card's choices included. */
  .embed-inner :deep(:is(button, select, input:not([type="checkbox"]):not([type="radio"]))) { min-height: 44px; }
}
.hint { display: block; margin-top: 6px; color: var(--muted-3); font-size: 12px; }
.dim { color: var(--faint); font-weight: 400; }
.mono { font-family: var(--mono); font-size: 13px; }
.short { width: 200px; }
.task { font-family: var(--ui); font-size: 14px; min-height: 90px; }
.policy-block { margin-bottom: 18px; padding-bottom: 4px; border-bottom: 1px solid var(--border); }
.policy-note { margin: 0 0 12px; color: var(--muted-2); font-size: 12px; line-height: 1.5; }
.grid3 { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 14px; }
.check { display: flex; align-items: flex-start; gap: 10px; margin: 4px 0 0; font-size: 13px; color: var(--text); cursor: pointer; }
.check input { width: auto; margin-top: 2px; }
.mcp-pick { margin: 0 0 6px; }
.mcp-badge { display: inline-block; margin-left: 6px; padding: 1px 6px; border: 1px solid var(--border-2); border-radius: 4px; color: var(--muted-3); font-size: 11px; font-weight: 700; }
.ephemeral-row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 8px; }
.ephemeral-row input[data-ephemeral-name] { width: 180px; max-width: 100%; }
.ephemeral-save { margin: 0; align-items: center; }
.ephemeral-save input { margin-top: 0; }
.row { position: sticky; bottom: 0; background: var(--bg); padding-top: 8px; display: flex; align-items: center; gap: 10px; padding-bottom: 8px; }
.note-inline { font-size: 12px; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
.warn { margin: 6px 0 0 28px; font-size: 12px; line-height: 1.5; color: var(--warn); }
@media (max-width: 760px) {
  .grid3 { grid-template-columns: 1fr; }
  .row button { min-height: 44px; }
  .row { align-items: stretch; flex-wrap: wrap; }
  .note-inline { flex-basis: 100%; }
}
</style>
