<script setup>
import CommitTrailer from "./CommitTrailer.vue"
import { browserZone } from '../lib/schedule.js'
import RoutineFields from './RoutineFields.vue'
import { config } from '../auth.js'
import { EXAMPLES, KINDS, ruleConflicts, rulesFor, rulesPrompt, scheduleWords, SYSTEM_PROMPT_MAX, titleFrom, withRules } from '../lib/new-task.js'
import { ref, computed, onMounted, watch, nextTick, useId } from 'vue'
import { api } from '../api.js'
import {
  agentPayload, buildEphemeralApiSources, defaultAgentForm, defaultPolicy, ephemeralNameFromUrl,
  filterAgentOptions, gitPatIdsPayload, gitPatOptions, gitPatSelectionFor, mcpBadgeLabel, policyFromForm,
  policyPayload, toolsPlaceholder, commandsPlaceholder, authLabel, authOptions, credentialReadiness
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

const ids = useId()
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
  mode: props.initialMode === 'Scheduled' ? 'Scheduled' : 'Interactive',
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
// A refusal about a field in there would otherwise point at something out of sight.
const moreOpen = ref(false)
watch(error, text => { if (text && !placeholders.value.length && !(needsSchedule.value && !form.value.schedule.trim())) moreOpen.value = true })
watch(secretOpen, open => { if (open) moreOpen.value = true })
const needsPrompt = computed(() => form.value.mode !== 'Interactive')
const needsSchedule = computed(() => form.value.mode === 'Scheduled')
// A scheduled session can only count from its start; the card disables the other basis, and
// the value follows so the backend is never sent a combination it refuses.
watch(needsSchedule, scheduled => { if (scheduled) autoDelete.value = { ...autoDelete.value, from: 'start' } })
// "As a routine" is Scheduled. "Work on its own" is Autonomous, a choice of now only.
const onItsOwn = ref(false)
watch(onItsOwn, value => { if (!needsSchedule.value) form.value.mode = value ? 'Autonomous' : 'Interactive' })
function setWhen(routine) { form.value.mode = routine ? 'Scheduled' : onItsOwn.value ? 'Autonomous' : 'Interactive' }
// A scheduled run has no browser (AgentPodSpecFactory), so that pair is refused here, with the way out.
const browserReady = computed(() => config.browserEnabled !== false)
const kind = ref(browserReady.value && props.initialMode !== 'Scheduled' ? 'browser' : 'research')
const kindBlocked = key => key !== 'browser' ? '' : !browserReady.value ? 'The browser is switched off on this instance.'
  : needsSchedule.value ? 'A routine has no browser. Use Research for pages that need no sign-in.' : ''
const routineBlocked = computed(() => kind.value === 'browser' ? 'Not for browser work: a routine has no browser. Use Research for pages that need no sign-in.' : '')
const rules = computed(() => rulesFor(kind.value))
// Per kind: the first rule means something else for code, and unticking "sends" in Research had
// allowed pushing as well.
const ticked = ref(Object.fromEntries(KINDS.map(k => [k.key, rulesFor(k.key).map(rule => rule.key)])))
const tickedRules = computed({ get: () => ticked.value[kind.value], set: value => { ticked.value = { ...ticked.value, [kind.value]: value } } })
const rulesText = computed(() => rulesPrompt(kind.value, tickedRules.value, needsSchedule.value))
const conflicts = computed(() => needsSchedule.value ? ruleConflicts(form.value.prompt, kind.value, tickedRules.value) : [])
const examples = computed(() => EXAMPLES[kind.value])
// An example takes the place of what was written; the text it replaced can be had back until the
// person writes on. Going from one untouched example to the next loses nothing.
const replaced = ref('')
const isExample = text => Object.values(EXAMPLES).some(list => list.some(([, example]) => example === text))
async function useExample(text) {
  const before = form.value.prompt
  if (before === text) return
  replaced.value = before.trim() && !isExample(before) ? before : ''
  form.value.prompt = text
  fromExample.value = true
  await nextTick()
  selectPlaceholder()
}
function undoExample() { form.value.prompt = replaced.value; replaced.value = ''; taskBox.value?.focus() }

// What the page is about to do, next to the button that does it: on a phone all of it is below the
// screen. Each part leads to where it is changed.
const whenSummary = computed(() => needsSchedule.value ? scheduleWords(form.value.schedule) || 'No time chosen' : onItsOwn.value ? 'Now, on its own' : 'Now')
const rulesSummary = computed(() => { const n = tickedRules.value.length; return !n ? 'No rules' : needsSchedule.value ? `${n} thing${n === 1 ? '' : 's'} not allowed` : `Asks before ${n} thing${n === 1 ? '' : 's'}` })
const agentSummary = computed(() => `${agentChoices.value.find(o => o.value === form.value.agent)?.label || form.value.agent}, ${form.value.authMode === 'CustomEndpoint' ? 'own endpoint' : authLabel(form.value.authMode).replace('Subscription', 'subscription')}`)
const page = ref(null)
async function jump(selector, { details = false } = {}) {
  if (details) moreOpen.value = true
  await nextTick()
  const target = page.value?.querySelector(selector)
  target?.scrollIntoView({ block: 'center' })
  target?.focus({ preventScroll: true })
}
const toBilling = () => jump('[data-auth-option][aria-pressed="true"], [data-auth-option]', { details: true })
const narrow = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 760px)').matches === true
// Sent whatever kind is picked, so it is said and changed in one place that is always there.
const gitAccess = computed(() => {
  if (!gitPats.value.length) return ''
  const chosen = gitPats.value.filter(pat => selectedGitPats.value.includes(pat.id))
  return chosen.length ? `This session can use your Git tokens for ${chosen.map(pat => pat.host).join(', ')}.` : 'This session gets none of your Git tokens.'
})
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
    agentChoices.value = filterAgentOptions(allowed?.agents)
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
const fromExample = ref(false)
const placeholders = computed(() => props.initialPrompt || fromExample.value ? placeholdersIn(form.value.prompt) : [])
const placeholderConfirmed = ref(false)
watch(() => form.value.prompt, () => { placeholderConfirmed.value = false })
onMounted(async () => {
  if (!placeholdersIn(props.initialPrompt).length) return
  await nextTick()
  selectPlaceholder()
})
function selectPlaceholder() {
  const box = taskBox.value
  if (!box) return
  if (!placeholdersIn(form.value.prompt).length) { box.focus(); return }
  const first = form.value.prompt.indexOf(placeholdersIn(form.value.prompt)[0])
  box.focus()
  box.setSelectionRange(first, first + placeholdersIn(form.value.prompt)[0].length)
}

async function submit() {
  error.value = ''
  if (needsSchedule.value && !form.value.schedule.trim()) {
    error.value = 'Choose when this routine runs before you save it.'
    void jump('[data-routine-time], [data-schedule]')
    return
  }
  if (unattendedBlocked.value) {
    error.value = `${readiness.value.text}${readyAlternative.value ? ` Your saved ${sourceName(readyAlternative.value)} would work: choose it under the agent’s billing.` : ''}`
    return
  }
  if (placeholders.value.length && (form.value.mode !== 'Interactive' || !placeholderConfirmed.value)) {
    if (form.value.mode === 'Interactive') placeholderConfirmed.value = true
    error.value = form.value.mode === 'Interactive'
      ? `Still to fill in: ${placeholders.value.join(', ')}. Replace them, or press Start task again to let the agent ask you.`
      : `Still to fill in: ${placeholders.value.join(', ')}. A scheduled run would use them as they are — replace them first.`
    taskBox.value?.focus()
    return
  }
  // Ticking a rule again after the text was written can still pass the limit.
  if (withRules(form.value.systemPrompt, rulesText.value).length > SYSTEM_PROMPT_MAX) {
    error.value = `The system prompt and the rules are longer than ${SYSTEM_PROMPT_MAX.toLocaleString()} characters together. Shorten the system prompt.`
    void jump('[data-system-prompt]', { details: true })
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
      title: form.value.title.trim() || titleFrom(form.value.prompt) || 'Session',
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
      systemPrompt: withRules(form.value.systemPrompt, rulesText.value) || null,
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
      image: form.value.image.trim() || null,
      commitTrailer: form.value.commitTrailer,
      runAsRoot: form.value.runAsRoot,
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
    <div :class="embedded ? 'embed-inner' : 'modal'" class="new-task" ref="page">
      <h1 class="form-title">What should get done?</h1>
      <div class="kinds" role="group" aria-label="Kind of work">
        <button v-for="k in KINDS" :key="k.key" type="button" class="kind" :class="{ on: kind === k.key }" :aria-pressed="kind === k.key ? 'true' : 'false'"
          :data-kind="k.key" :disabled="!!kindBlocked(k.key) && kind !== k.key" @click="kind = k.key">
          <strong>{{ k.name }}</strong><span>{{ kindBlocked(k.key) || k.info }}</span></button>
      </div>
      <div class="columns">
        <div class="left">
          <div class="task-card">
            <label for="new-task-text">Describe it the way you would to a colleague</label>
            <small v-if="placeholders.length" class="hint" data-new-placeholders>Replace the parts in [brackets]: {{ placeholders.join(', ') }}</small>
            <p v-if="replaced" class="undo" role="status" data-example-undo>The example replaced your text. <button type="button" @click="undoExample">Undo</button></p>
            <textarea id="new-task-text" ref="taskBox" v-model="form.prompt" class="task" data-new-task @input="replaced = ''"
              :placeholder="needsPrompt ? 'What should the agent do?' : 'What should the agent do? Leave it empty to start and write in the chat.'"></textarea>
          </div>
        <!-- A picked repository stays in sight when the kind changes: it is still sent. -->
          <div v-show="kind === 'code' || repos.length" class="card sect" data-new-repositories>
          <label>Repositories <span class="dim">— optional, pick one or more</span></label>
          <RepoPicker v-model="repos" @connected="connected = $event" />
        </div>
          <details class="examples" :open="!narrow" data-examples>
            <summary>Or start from an example</summary>
            <button v-for="[label, text] in examples" :key="label" type="button" data-example @click="useExample(text)"><span>{{ label }}</span><span class="use" aria-hidden="true">Use</span></button>
          </details>
        </div>
        <div class="right">
          <fieldset>
            <legend>When</legend>
            <div class="when">
              <button type="button" :aria-pressed="needsSchedule ? 'false' : 'true'" data-when="now" @click="setWhen(false)">Now</button>
              <button type="button" :aria-pressed="needsSchedule ? 'true' : 'false'" data-when="routine" :disabled="!!routineBlocked"
                :aria-describedby="routineBlocked ? 'routine-blocked' : undefined" @click="setWhen(true)">As a routine</button>
            </div>
            <small v-if="routineBlocked" id="routine-blocked" class="hint" data-routine-blocked>{{ routineBlocked }}</small>
            <RoutineFields v-if="needsSchedule" v-model:schedule="form.schedule" v-model:time-zone="form.timeZone" class="routine-fields">
              <small v-if="initialScheduleHint && form.schedule === initialSchedule && form.timeZone === browserZone()" class="hint" data-new-schedule-local>{{ initialScheduleHint }}</small>
            </RoutineFields>
          </fieldset>
        <p v-if="unattendedBlocked" class="warn unattended" data-new-unattended-login>{{ readiness.text }}<template v-if="readyAlternative"> Your saved {{ sourceName(readyAlternative) }} would work: choose it under the agent’s billing.</template>
          <button type="button" class="to-billing" data-open-billing @click="toBilling">Choose agent and billing</button></p>
          <fieldset data-new-rules tabindex="-1">
            <legend>{{ needsSchedule ? 'Tell the agent not to' : 'Tell the agent to ask before it' }}</legend>
            <!-- Said, never decided: unticking a rule by itself would undo a choice nobody saw change. -->
            <p v-for="conflict in conflicts" :key="conflict.key" class="conflict" role="status" :data-rule-conflict="conflict.key">Your task asks the agent to “{{ conflict.word }}”, and the rule below tells it not to {{ conflict.act }}. Untick the rule if this routine should.</p>
            <label v-for="rule in rules" :key="rule.key" class="rule"><span>{{ needsSchedule ? rule.act : rule.label }}</span>
              <input v-model="tickedRules" type="checkbox" :value="rule.key" :data-rule="rule.key" /></label>
            <!-- What we ask for, not what will happen: nothing holds the agent to it. -->
            <small v-if="tickedRules.length" class="hint" data-rules-hint>{{ needsSchedule ? 'Nobody can answer during a routine. We ask the agent to skip these steps and report them. ' : '' }}An instruction to the agent, not a lock.</small>
            <small v-if="needsSchedule" class="hint" data-rules-fixed>The rules are fixed once the routine is saved. To change them later, create it again.</small>
            <details class="preview" open data-rules-preview><summary>Adds to the instructions</summary>
              <p>{{ rulesText || 'Nothing. No rule is ticked.' }}</p></details>
          </fieldset>
        <div class="field">
          <label>Project</label>
          <select v-model="form.projectId" aria-label="Project" :disabled="busy || secretOpen"><option value="">No project</option><option v-for="project in allProjects" :key="project.id" :value="project.id">{{ project.name }}</option><option value="__new__">New project…</option></select>
        </div>
        <div v-if="creatingProject" class="field">
          <label for="new-project-name">Project name</label>
          <input id="new-project-name" v-model="newProjectName" maxlength="80" :disabled="busy" />
          <small class="hint">No project secrets are selected initially. You can configure them in Projects.</small>
        </div>
        </div>
      </div>
          <details class="more" data-new-more :open="moreOpen" @toggle="moreOpen = $event.target.open">
            <summary>Agent, image and tools</summary>
            <div class="more-body">
              <div class="field">
                <label :for="ids + '-title'">Title <span class="dim">— empty: the first words of the task</span></label>
                <input :id="ids + '-title'" v-model="form.title" data-new-title :placeholder="titleFrom(form.prompt) || 'e.g. Resolve ticket OPS-1423'" />
              </div>
              <div class="field">
                <label :for="ids + '-description'">Description <span class="dim">— what is this agent for? Shown to the other agents of the project.</span></label>
                <input :id="ids + '-description'" v-model="form.description" data-description maxlength="500" placeholder="e.g. Reviews merge requests and hands findings to the coder" />
              </div>
              <label v-if="!needsSchedule" class="check own"><input v-model="onItsOwn" type="checkbox" data-autonomous />
                <span><b>Work on its own</b>, without waiting for me. The session ends when the task is done.</span></label>
        <AgentDecisionCard v-model:agent="form.agent" v-model:auth-mode="form.authMode"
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
        <SystemPromptField v-model="form.systemPrompt" :added="rulesText" />
        <GitPatPicker v-model="selectedGitPats" :options="gitPats" />
        <p v-if="gitAccess" class="hint git-access" data-git-access>{{ gitAccess }}</p>
        <InlineSecret v-if="secretsLoaded" v-model:open="secretOpen"
          :project="selectedProject" :chosen="chosen" :disabled="busy" @created="secretCreated" />
        <SecretGrantsPicker v-model="selectedGrants" v-model:selected="selectedSecrets" :selectable="secrets.map(s => s.id)"
          :in-project="!!selectedProject" :options="storedSecrets" />
        <SecretConflictNote :secrets="chosen" />
      <div class="card sect">
        <label class="check">
          <input type="checkbox" v-model="form.autoApprove" :disabled="loadingDefaults" data-new-auto-approve />
          <span><b>Auto approve</b> — run tools without asking. Recommended only for non-root containers.</span>
        </label>
        <p v-if="form.autoApprove && form.runAsRoot" class="warn">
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
          <div class="field"><label>Container image</label><input data-image v-model="form.image" class="mono" placeholder="default agent image" /></div>
          <SessionResourceFields v-model="resources" />
          <label class="check">
            <input data-root type="checkbox" v-model="form.runAsRoot" />
            <span><b>Run as root</b> — only if the task needs system packages (apt, npm&nbsp;-g, …)</span>
          </label>
        </div>
      </DeveloperSettings>
            </div>
          </details>
      <p v-if="projectNotice" role="status" data-project-notice>{{ projectNotice }}</p>
      <p v-if="error" class="err" role="alert">{{ error }}</p>

          <div class="finish">
          <div class="summary" role="group" aria-label="What will happen" data-new-summary>
            <button type="button" data-summary="when" @click="jump(needsSchedule ? '[data-routine-repeat]' : '[data-when=now]')">{{ whenSummary }}</button>
            <button type="button" data-summary="rules" @click="jump('[data-rule]')">{{ rulesSummary }}</button>
            <button type="button" data-summary="agent" @click="toBilling">{{ agentSummary }}</button>
          </div>
          <div class="row">
            <button class="primary" data-submit :disabled="loadingDefaults || busy || secretOpen || secretClash" @click="submit">{{ busy ? (needsSchedule ? 'Saving…' : 'Starting…') : needsSchedule ? 'Save routine' : 'Start task' }}</button>
            <button @click="$emit('close')">Cancel</button>
          </div>
          </div>
    </div>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: var(--overlay); display: flex; align-items: flex-start; justify-content: center; padding: 24px; overflow-y: auto; z-index: 50; }
.modal { max-width: 100%; background: var(--panel); border: 1px solid var(--border-2); border-radius: var(--radius-lg); padding: 22px; }
.modal { width: 1100px; }
.embed-inner { max-width: 1100px; margin: 0 auto; }
.form-title { margin: 12px 0 28px; font-size: clamp(30px, 4vw, 46px); font-weight: 600; line-height: 1.1; }
.kinds { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; margin-bottom: 28px; }
.kind { display: flex; flex-direction: column; gap: 3px; min-height: 76px; padding: 12px 18px; border: 2px solid var(--border); border-radius: 16px; background: none; color: var(--text); text-align: left; white-space: normal; }
.kind strong { font-size: 18px; font-weight: 600; } .kind span { color: var(--muted); font-size: 15px; font-weight: 400; }
.kind:hover:not(:disabled) { border-color: var(--accent); }
.kind.on { border-color: var(--accent); background: var(--soft); }
.kind:disabled { opacity: 1; border-style: dashed; cursor: not-allowed; } .kind:disabled strong { color: var(--muted); }
.columns { display: flex; flex-wrap: wrap; gap: 28px 40px; align-items: flex-start; }
.left { flex: 3 1 440px; min-width: 0; } .right { flex: 2 1 320px; min-width: 0; display: flex; flex-direction: column; gap: 22px; }
.task-card { padding: 22px; border-radius: 20px; background: var(--panel-2); }
.task-card label, legend { margin: 0 0 12px; padding: 0; color: var(--strong); font: 600 16px/1.4 var(--ui); }
fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.examples { margin-top: 24px; }
.examples > summary { min-height: 44px; color: var(--strong); font: 600 16px/44px var(--ui); cursor: pointer; }
.use { flex: none; color: var(--accent); font-size: 15px; font-weight: 600; }
.undo { margin: 0 0 10px; color: var(--muted); font-size: 15px; } .undo button { min-height: 32px; margin-left: 6px; }
.task-card .hint { margin: 0 0 10px; }
.git-access { margin: -4px 0 16px; }
.examples button { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; min-height: 48px; padding: 8px 0; border: 0; border-top: 1px solid var(--border); border-radius: 0; background: none; color: var(--text); font-size: 16px; font-weight: 400; text-align: left; white-space: normal; }
.examples button:hover { color: var(--accent); background: none; }
.when { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 4px; border-radius: 14px; background: var(--panel-2); }
.when button { min-height: 44px; border: 0; border-radius: 11px; background: none; color: var(--text); font-size: 16px; font-weight: 600; }
.when button[aria-pressed='true'] { background: var(--bg); box-shadow: 0 1px 3px var(--shadow-sm); }
.when button:disabled { color: var(--muted); opacity: 1; cursor: not-allowed; }
.routine-fields { margin-top: 14px; }
.rule { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 46px; margin: 0; border-bottom: 1px solid var(--border); color: var(--text); font-size: 16px; font-weight: 400; cursor: pointer; }
.rule input { flex: none; width: 22px; height: 22px; accent-color: var(--accent); }
.conflict { margin: 0 0 10px; padding: 12px 14px; border-radius: 12px; background: var(--ask); color: var(--text); font-size: 15px; }
.preview { margin-top: 10px; } .preview summary { min-height: 28px; color: var(--muted); font-size: 14px; line-height: 28px; cursor: pointer; }
.preview p { margin: 4px 0 0; padding: 10px 14px; border-radius: 12px; background: var(--panel-2); font-size: 14px; }
.more > summary { min-height: 32px; color: var(--accent); font-size: 16px; font-weight: 600; cursor: pointer; list-style: none; }
.more > summary::-webkit-details-marker { display: none; }
.more > summary::after { content: ' +'; } .more[open] > summary::after { content: ' −'; }
.more > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 6px; }
.more { margin-top: 26px; padding-top: 14px; border-top: 1px solid var(--border); }
.more-body { max-width: 760px; padding-top: 14px; } .own { margin: 0 0 16px; }
.left > .sect { margin: 16px 0 0; }
.sect { padding: 18px 20px; margin-bottom: 16px; }
.field.last { margin-bottom: 0; }
.chips-box { display: inline-flex; gap: 2px; background: var(--input); border: 1px solid var(--border-2); border-radius: var(--radius); padding: 3px; }
.chip { font-size: 12px; font-weight: 700; padding: 6px 14px; border-radius: 8px; border: none; background: none; color: var(--muted-3); }
.chip:hover { color: var(--text); background: none; }
.chip.on { background: var(--border-2); color: var(--strong); }
.warn.unattended { margin: 0; padding: 14px 16px; border-radius: 14px; background: var(--warn-surface); font-size: 14px; }
.to-billing { display: block; min-height: 32px; margin-top: 8px; font-size: 14px; }
/* Touch targets are 44 px (#654); the drawn chip grows rather than an invisible area, because the
   chips sit edge to edge in their box. */
@media (pointer: coarse), (max-width: 760px) {
  .chip, .more > summary { min-height: 44px; }
  .more > summary, .preview summary { min-height: 44px; line-height: 44px; }
  .to-billing, .summary button, .undo button { min-height: 44px; }
  /* The same for every control of the form, the agent card's choices included. */
  .embed-inner :deep(:is(button, select, input:not([type="checkbox"]):not([type="radio"]))) { min-height: 44px; }
}
.hint { display: block; margin-top: 8px; color: var(--muted); font-size: 14px; }
.dim { color: var(--faint); font-weight: 400; }
.mono { font-family: var(--mono); font-size: 13px; }
.short { width: 200px; }
.task { min-height: 200px; padding: 14px 16px; border-color: transparent; border-radius: 14px; background: var(--bg); font: 17px/1.55 var(--ui); }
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
.finish { position: sticky; z-index: 2; bottom: 0; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 20px; margin-top: 18px; padding-block: 8px; border-top: 1px solid var(--border); background: var(--bg); }
.summary { display: flex; flex-wrap: wrap; gap: 0 6px; }
.summary button { min-height: 32px; padding: 0 10px; border: 0; border-radius: 8px; background: none; color: var(--accent); font-size: 14px; font-weight: 600; text-align: left; }
.summary button:hover { background: var(--soft); }
.row { flex: 1 1 340px; display: flex; align-items: center; gap: 10px; }
.row button { min-height: 52px; border-radius: 14px; font-size: 17px; } .row { justify-content: flex-end; } .row .primary { flex: 0 1 420px; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
.warn { margin: 6px 0 0 28px; font-size: 12px; line-height: 1.5; color: var(--warn); }
/* One row on a phone: two took a sixth of the screen from the text box. */
@media (max-width: 760px) {
  .summary { flex: 1 1 100%; flex-wrap: nowrap; justify-content: space-between; gap: 0; }
  .summary button { min-width: 0; padding-inline: 4px; font-size: 13px; line-height: 1.25; }
}
@media (max-width: 760px) {
  .grid3 { grid-template-columns: 1fr; }
}
</style>
