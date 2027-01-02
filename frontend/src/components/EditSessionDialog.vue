<script setup>
import CommitTrailer from "./CommitTrailer.vue"
import RepositorySettings from "./RepositorySettings.vue"
import { usedByDefault, useRepositoryChoices } from "../lib/repository-settings.js"
import RoutineFields from './RoutineFields.vue'
import RoutineBrowserField from './RoutineBrowserField.vue'
import { systemPromptError } from '../lib/new-task.js'
import { useProgressWarnings } from '../lib/progress-warning.js'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { api } from '../api.js'
import {
  accountsFor, agentPayload, buildEphemeralApiSources, defaultAccountId, defaultAgentForm, ephemeralNameFromUrl,
  filterAgentOptions, gitPatIdsChange, gitPatOptions, gitPatSelectionFor, policyPayload,
  toolsPlaceholder, commandsPlaceholder
} from '../lib/agent.js'
import { autoDeleteForm, autoDeletePayload } from '../lib/expiry.js'
import McpSection from './McpSection.vue'
import { errorField } from '../lib/error-field.js'
import { developerNote } from '../lib/developer-note.js'
import DeveloperSettings from './DeveloperSettings.vue'
import RepoPicker from './RepoPicker.vue'
import GitPatPicker from './GitPatPicker.vue'
import { sessionCapabilities } from '../lib/access.js'
import InlineSecret from './InlineSecret.vue'
import { useInlineSecret } from '../lib/inline-secret.js'
import SecretGrantsPicker from './SecretGrantsPicker.vue'
import { notify } from '../lib/toasts.js'
import SecretConflictNote from './SecretConflictNote.vue'
import { secretIdsChange, secretOptions, chosenSecrets, secretConflicts } from '../lib/secrets.js'
import ModelPicker from './ModelPicker.vue'
import AgentDecisionCard from './AgentDecisionCard.vue'
import AutoDeleteCard from './AutoDeleteCard.vue'
import SystemPromptField from './SystemPromptField.vue'
import SessionResourceFields from './SessionResourceFields.vue'
import { canApplyNow, resourceForm, resourcePayload, resourcesChanged } from '../lib/resources.js'

const progress = useProgressWarnings()
const props = defineProps({ session: Object, projects: Array, embedded: { type: Boolean, default: false },
  // A resource field to open and focus at the start, by its data-resource name.
  field: { type: String, default: '' } })
const emit = defineEmits(['project-updated', 'close', 'updated'])

const f = ref({})
const resources = ref(resourceForm(null))
// A running interactive session gets new resources only through a restart; the owner chooses
// between now (pause and resume, conversation kept) and its next start.
const restartNow = ref(true)
const resourcesDirty = computed(() => resourcesChanged(resources.value, props.session))
// Variables the dialog's choices give the session against what it has now. A difference is a change
// the running process only sees after a restart, so the same restart is offered for it (#255).
const envSecretsDirty = computed(() => {
  // Until the store is loaded there is nothing to compare with; it would read as "all removed".
  if (!storedSecrets.value.length) return false
  const ids = list => list.filter(s => s.delivery === 'env').map(s => s.id).sort().join()
  return ids(props.session.effectiveSecrets || []) !== ids(chosen.value)
})
const resourcesPending = computed(() => resourcesDirty.value || props.session.resourcesPendingRestart)
const secretsPending = computed(() => envSecretsDirty.value || props.session.secretsPendingRestart)
const repos = ref([])
// A session from before the choice has none and uses them. A repository that is added here counts as in New task, but
// only ever to leave the settings out: what the session already does without is not switched on by a default.
const settingsChoice = ref(null)
const listedRepos = ref([])
const { choices: settingsChoices, offUnlessChosen, read: readSettingsChoices } = useRepositoryChoices(() => api.repositorySettings(), () => api.sessionDefaults())
const storedSettings = computed(() => props.session.repositorySettings ?? true)
const addedRepos = computed(() => repos.value.filter(repo => !(props.session.repos || []).some(before => before.url === repo.url)))
// Without a value the hub decides about the first repository by the administrator's default, so what the box shows has to be said.
const firstRepository = computed(() => !scheduled.value && props.session.repositorySettings == null && !props.session.repos?.length && repos.value.length > 0)
watch(() => addedRepos.value.length, count => { if (count) void readSettingsChoices() })
const useSettings = computed({
  get: () => settingsChoice.value ?? (storedSettings.value && usedByDefault(addedRepos.value, settingsChoices.value, listedRepos.value, offUnlessChosen.value)),
  set: value => { settingsChoice.value = value }
})
const repositorySettingsDirty = computed(() => useSettings.value !== storedSettings.value)
const repositorySettingsPending = computed(() => repositorySettingsDirty.value || props.session.repositorySettingsPendingRestart)
const offerRestart = computed(() => !scheduled.value && canApplyNow(props.session) && (resourcesPending.value || secretsPending.value || repositorySettingsPending.value))
// When the changes apply, said once beside Save.
const nextStartNote = computed(() => !scheduled.value && !offerRestart.value && resourcesDirty.value && props.session.phase === 'Running')
const timingNote = computed(() => {
  if (scheduled.value && f.value.openedUploadSites && (!f.value.scheduledBrowser || f.value.uploadSites !== f.value.openedUploadSites))
    return 'Removing upload websites takes effect immediately. Other changes apply next run.'
  if (scheduled.value) return 'Changes apply from the next scheduled run; a run in progress keeps going.'
  if (offerRestart.value && restartNow.value) return ''
  if (offerRestart.value) return `The new ${restartWhat.value} apply at the next start; everything else applies now.`
  if (nextStartNote.value) return `New resources apply at the session's next start; a running ${props.session.mode.toLowerCase()} session is not restarted for them.`
  return 'Title, auto approve, auto-delete and secret files apply now; image, root mode, resources, system prompt and secret variables at the next start.'
})
const restartWhat = computed(() => [resourcesPending.value && 'resources', secretsPending.value && 'secret variables', repositorySettingsPending.value && 'repository setting'].filter(Boolean).join(' and '))
const autoDelete = ref(autoDeleteForm(null))
const developer = ref(null)
const connected = ref(false)
const busy = ref(false)
const error = ref('')
const credentialStatus = ref({})
const providerAccounts = ref({})
// Stored git PATs, ticked as the session has them (null = all). Re-derived when the list
// arrives or the session changes; the change is only sent when it differs (see gitPatIdsChange).
const gitPats = computed(() => gitPatOptions(credentialStatus.value))
const selectedGitPats = ref([])
watch([gitPats, () => props.session.id], ([options]) => {
  selectedGitPats.value = gitPatSelectionFor(props.session.gitPatIds, options)
})
const allowedAgents = ref([])
const agentChoices = computed(() => filterAgentOptions(allowedAgents.value, { include: props.session?.agent }))
// Saved MCP servers from the personal library (own + org + shared with me).
const savedMcpServers = ref([])
const selectedMcpIds = ref([])
const ephemeralUrl = ref('')
const ephemeralName = ref('')
const ephemeralSaveToLibrary = ref(false)

const scheduled = computed(() => props.session.mode === 'Scheduled')
const sitesConflict = ref(null)
const sitesNotice = ref(null)
function resolveSites(useSaved) {
  f.value.openedUploadSites = sitesConflict.value.join('\n')
  if (useSaved) f.value.uploadSites = f.value.openedUploadSites
  sitesConflict.value = null
}
// The task as this dialog last took it from the session (#728 review). The app refreshes the session
// every few seconds without reopening the dialog, so comparing with the live prop would turn a task
// changed elsewhere (another tab, MCP) into a "change" here, and saving a title would send the old
// text back over it.
const openedPrompt = ref('')
const taskEdited = computed(() => scheduled.value && f.value.prompt !== openedPrompt.value)
const conflictNotice = ref(null)
const currentTask = ref(props.session.prompt || '')
const taskConflict = computed(() => taskEdited.value && currentTask.value !== openedPrompt.value)
// Untouched, the field simply follows the session; only an edit in progress is held and asked about.
watch(() => props.session.prompt, prompt => {
  currentTask.value = prompt || ''
  if (taskEdited.value) return
  f.value.prompt = prompt || ''
  openedPrompt.value = prompt || ''
})
function takeNewTask() { f.value.prompt = currentTask.value; openedPrompt.value = f.value.prompt }
function keepMyTask() { openedPrompt.value = currentTask.value }
// Refused by the hub as on create; saying so at the field beats a 400 after Save. Only once the
// field was changed: an untouched task is not sent, so it cannot block saving a title.
const taskMissing = computed(() => taskEdited.value && !f.value.prompt.trim())
const automated = computed(() => props.session.mode !== 'Interactive')

function reset(session) {
  settingsChoice.value = null
  f.value = {
    title: session.title,
    timeZone: session.timeZone || 'Etc/UTC',
    schedule: session.schedule || '',
    description: session.description || '',
    systemPrompt: session.systemPrompt || '',
    prompt: session.prompt || '',
    image: session.image || '',
    commitTrailer: session.commitTrailer ?? null,
    runAsRoot: !!session.runAsRoot,
    autoApprove: !!session.autoApprove,
    scheduledBrowser: !!session.scheduledBrowser,
    uploadSites: (session.routineUploadSites || []).join('\n'),
    openedUploadSites: (session.routineUploadSites || []).join('\n'),
    autoUpdateRuntimeImages: session.autoUpdateRuntimeImages ?? 'default',
    mcpConfigJson: session.mcpConfigJson || '',
    projectId: session.projectId || '',
    ...defaultAgentForm(session),
    modelEffort: session.modelEffort || '',
    credentialId: session.credentialId || '',
    accountFailover: session.accountFailover === 'off' ? 'off' : 'auto'
  }
  sitesConflict.value = null
  currentTask.value = session.prompt || ''
  openedPrompt.value = session.prompt || ''
  autoDelete.value = autoDeleteForm(session)
  resources.value = resourceForm(session)
  restartNow.value = true
  repos.value = (session.repos || []).map(repo => ({ ...repo }))
  selectedMcpIds.value = [...(session.mcpServerIds || [])]
  ephemeralUrl.value = ''
  ephemeralName.value = ''
  ephemeralSaveToLibrary.value = false
  busy.value = false
  error.value = ''
}

reset(props.session)
watch(() => props.session.id, () => reset(props.session))

// Stored secrets, ticked as the session has them. The options follow the project chosen here, so
// moving the session shows what it would get in the other project (docs/session-secrets.md).
const storedSecrets = ref([])
const selectedProject = computed(() => (props.projects || []).find(project => project.id === f.value.projectId) || null)
const secrets = computed(() => secretOptions(storedSecrets.value, selectedProject.value))
const selectedGrants = ref([])
watch(() => props.session.id, () => { selectedGrants.value = (props.session.secretGrants || []).map(g => ({ ...g })) }, { immediate: true })
const selectedSecrets = ref([])
// Refused by the hub too; disabling the button keeps the owner from finding out only afterwards (#253).
const chosen = computed(() => chosenSecrets(storedSecrets.value, selectedSecrets.value, selectedGrants.value))
const secretClash = computed(() => secretConflicts(chosen.value).length > 0)
const { secretOpen, secretsLoaded, secretCreated } = useInlineSecret(
  selectedProject, storedSecrets, secrets, selectedSecrets, selectedGrants, () => props.session.secretIds, emit)

onMounted(async () => {
  const field = props.field && formBox.value?.querySelector(`[data-resource="${props.field}"]`)
  if (field) void showField(field)
  try { credentialStatus.value = await api.getCredentialStatus() } catch { /* advisory only */ }
  try { providerAccounts.value = (await api.listProviderAccounts()) || {} } catch { /* one login needs no choice */ }
  try {
    const allowed = await api.getAllowedAgents()
    allowedAgents.value = allowed?.agents || []
  } catch { /* keep unrestricted catalog */ }
  try { savedMcpServers.value = await api.mcpServers() } catch { /* library is optional */ }
  try {
    storedSecrets.value = (await api.listSecrets()) || []
    secretsLoaded.value = true
  } catch { /* older backend: no secrets */ }
})

watch(ephemeralUrl, (url) => {
  ephemeralName.value = String(url || '').trim() ? ephemeralNameFromUrl(url) : ''
})

/**
 * The account is sent only when the person changed it. A session without a pin shows the
 * default preselected; sending that back would pin the session to today's default and detach
 * it from a default changed later, which is not what leaving a field alone should do.
 */
function credentialChange() {
  const chosen = f.value.credentialId || ''
  const current = props.session.credentialId || ''
  if (chosen === current) return {}
  if (!current && chosen === defaultAccountId(accountsFor(providerAccounts.value, f.value.agent))) return {}
  return { credentialId: chosen }
}

const formBox = ref(null)
async function showError() {
  const field = errorField(formBox.value, error.value)
  if (field) await showField(field)
}
async function showField(field) {
  if (field.closest('[data-developer]')) developer.value?.show()
  const details = field.closest('details')
  if (details) details.open = true
  await nextTick()
  field.focus()
  field.scrollIntoView?.({ block: 'center' })
}
const secretWait = computed(() => secretOpen.value ? 'Save or cancel the new secret first.' : secretClash.value ? 'Two of the chosen secrets do not fit together.' : '')
const showSecrets = () => showField(formBox.value.querySelector('[data-edit-secrets] :is(input, select, button)'))
async function save() {
  error.value = scheduled.value ? '' : systemPromptError(f.value.systemPrompt)
  if (error.value) { void showError(); return }
  busy.value = true
  if (f.value.mcpConfigJson.trim()) {
    try { JSON.parse(f.value.mcpConfigJson) }
    catch { error.value = 'MCP config is not valid JSON.'; void showError(); busy.value = false; return }
  }
  try {
    const ephemeralApiSources = buildEphemeralApiSources({
      url: ephemeralUrl.value,
      name: ephemeralName.value,
      saveToLibrary: ephemeralSaveToLibrary.value
    })
    // Off has to be said as 0: null would mean "leave the stored deadline alone".
    const expiry = autoDeletePayload(autoDelete.value, { off: 0 })
    if (scheduled.value && props.session.schedule && !f.value.schedule.trim()) { error.value = 'Choose when this routine runs before you save it.'; busy.value = false; return }
    // What the page showed at the click is the limit: a late answer can leave the settings out, never bring them in, and
    // it must not add a restart that nobody was offered.
    const shown = useSettings.value, restart = offerRestart.value && restartNow.value
    if (settingsChoice.value === null && storedSettings.value && addedRepos.value.length) await readSettingsChoices()
    const newSettings = shown && useSettings.value
    const payload = scheduled.value
      // Auto approve and the auto-delete deadline are not part of the pod spec, so they are
      // safe to change for a scheduled session. Its schedule patches the CronJob itself;
      // the description ("" clears it) is plain metadata and applies immediately too.
      ? { commitTrailer: f.value.commitTrailer, schedule: f.value.schedule, timeZone: f.value.timeZone, title: f.value.title, description: f.value.description, projectId: f.value.projectId || null, autoApprove: f.value.autoApprove, ...expiry,
          ...(f.value.modelEffort !== (props.session.modelEffort || '') ? { modelEffort: f.value.modelEffort } : {}),
          ...(f.value.scheduledBrowser !== !!props.session.scheduledBrowser ? { scheduledBrowser: f.value.scheduledBrowser } : {}),
          ...(f.value.modelEffort !== (props.session.modelEffort || '') ? { modelEffort: f.value.modelEffort } : {}),
          ...(f.value.scheduledBrowser && f.value.uploadSites !== f.value.openedUploadSites
            ? { routineUploadSites: f.value.uploadSites.split('\n').filter(line => line.trim()),
                expectedRoutineUploadSites: f.value.openedUploadSites.split('\n').filter(Boolean) } : {}),
          // The task is patched into the CronJob's template like the schedule (#724). Sent only when
          // changed, so saving a title does not rewrite the template.
          ...(taskEdited.value ? { prompt: f.value.prompt, expectedPrompt: openedPrompt.value } : {}) }
      : {
          ...expiry,
          title: f.value.title,
          description: f.value.description,  // "" clears it
          systemPrompt: f.value.systemPrompt, // "" clears it; a scheduled session never sends it
          policy: policyPayload(f.value),
          image: f.value.image.trim(),          // empty = default agent image
          commitTrailer: f.value.commitTrailer,
          runAsRoot: f.value.runAsRoot,
          autoApprove: f.value.autoApprove,
          ...resourcePayload(resources.value),
          repos: repos.value,
          mcpConfigJson: f.value.mcpConfigJson,  // "" clears it
          mcpServerIds: selectedMcpIds.value,    // [] = none, null would mean unchanged
          // Omit when blank so existing session ephemerals are left unchanged (null on API).
          ...(ephemeralApiSources.length ? { ephemeralApiSources } : {}),
          projectId: f.value.projectId || null
        }
    if (firstRepository.value || newSettings !== storedSettings.value) payload.repositorySettings = newSettings
    if (!scheduled.value && f.value.authMode !== 'Auto') {
      Object.assign(payload, agentPayload(f.value))
    }
    // A schedule's secrets are edited like any other session's (#301): the hub rewrites the
    // CronJob template with them, so leaving them out here would make the Workspace row, removed
    // in #684, the only place a scheduled session's grants could change.
    if (JSON.stringify(selectedGrants.value) !== JSON.stringify(props.session.secretGrants || [])) payload.secretGrants = selectedGrants.value
    Object.assign(payload, secretIdsChange(selectedSecrets.value, secrets.value, !!selectedProject.value, props.session.secretIds))
    if (!scheduled.value) {
      Object.assign(payload, credentialChange())
      Object.assign(payload, gitPatIdsChange(selectedGitPats.value, gitPats.value, props.session.gitPatIds))
      // Sent only when changed: null means "unchanged" on the API, and the hub reads the stored
      // value when a limit is reported, so this applies to the running session at once.
      const storedFailover = props.session.accountFailover === 'off' ? 'off' : 'auto'
      if (f.value.accountFailover !== storedFailover) payload.accountFailover = f.value.accountFailover
    }
    if (f.value.autoUpdateRuntimeImages !== (props.session.autoUpdateRuntimeImages ?? 'default'))
      payload.autoUpdateRuntimeImages = f.value.autoUpdateRuntimeImages === 'default' ? null : f.value.autoUpdateRuntimeImages
    if (restart && !await progress.confirm(props.session.id, 'Restart')) return
    let updated = await api.updateSession(props.session.id, payload)
    if (payload.repositorySettings !== undefined && settingsChoice.value !== null) void api.rememberRepositorySettings(repos.value.map(repo => repo.url), payload.repositorySettings).catch(() => {})
    if (restart) {
      // Saved first, so a refused restart loses nothing: the values then apply at the next start.
      try {
        const id = props.session.id
        const result = await progress.saveBefore('Restart', version => version
          ? api.applySessionResources(id, version) : api.applySessionResources(id))
        if (!result) { emit('updated', updated); return }
        updated = result
      }
      catch (e) {
        error.value = `Saved, but the session was not restarted: ${e.message || e} The new ${restartWhat.value} apply the next time it starts.`
        return
      }
    }
    notify({ kind: 'ok', text: restart ? 'Saved. The session restarts with the new values.' : 'Session saved.' })
    emit('updated', updated)
  } catch (e) {
    if (e.status === 409 && e.code === 'upload_sites_changed' && Array.isArray(e.body?.sites)) {
      sitesConflict.value = e.body.sites
      await nextTick()
      sitesNotice.value?.scrollIntoView?.({ block: 'center' })
      sitesNotice.value?.focus({ preventScroll: true })
      return
    }
    if (taskEdited.value && e.status === 409) {
      try {
        currentTask.value = (await api.getSession(props.session.id)).prompt || ''
        if (taskConflict.value) {
          await nextTick()
          // Save is disabled now and its sticky footer can cover both choices on a phone.
          conflictNotice.value?.scrollIntoView?.({ block: 'center' })
          conflictNotice.value?.focus({ preventScroll: true })
          return
        }
      } catch { /* Keep the original error if the refresh fails. */ }
    }
    error.value = String(e.message || e)
    void showError()
  }
  finally { busy.value = false }
}
</script>

<template>
  <div :class="embedded ? 'embed' : 'overlay'" @click.self="embedded || $emit('close')">
    <div ref="formBox" :class="embedded ? 'embed-inner' : 'modal'">
      <h3 class="form-title">Edit session</h3>
      <h4 class="general">General</h4>
      <p class="note" v-if="scheduled">Agent, billing, tool rules and runtime settings cannot be changed here. Duplicate the routine and change them in the copy.</p>

      <div v-if="scheduled" class="card sect">
        <ModelPicker v-if="session.modelName && ['Claude', 'Codex'].includes(session.agent) && session.authMode !== 'CustomEndpoint'"
          fixed-model :model-value="session.modelName" :agent="session.agent" :auth-mode="session.authMode"
          :credential-id="session.resolvedCredentialId || session.credentialId" v-model:effort="f.modelEffort" />
        <RoutineFields v-model:schedule="f.schedule" v-model:time-zone="f.timeZone" :saved="session" />
        <RoutineBrowserField v-model="f.scheduledBrowser" v-model:sites="f.uploadSites" :has-sites="!!f.openedUploadSites" :auto-approve="f.autoApprove"
          :updates-runtime="!!session.outdatedImage && !session.scheduledBrowser" :own-image="!!session.image" />
        <div v-if="f.scheduledBrowser && sitesConflict" ref="sitesNotice" tabindex="-1" class="conflict" role="alert" data-sites-conflict>
          <p>Upload websites changed elsewhere. Saving your list can allow a website again.</p>
          <p>Currently saved</p>
          <p v-if="!sitesConflict.length">No websites</p>
          <p v-for="site in sitesConflict" :key="site"><bdi>{{ site }}</bdi></p>
          <div class="conflict-actions">
            <button type="button" data-sites-take @click="resolveSites(true)">Use saved list</button>
            <button type="button" data-sites-keep @click="resolveSites(false)">Keep my list</button>
          </div>
        </div>
        <p class="note">A previous job may delay the run.</p>
      </div>
      <div class="card sect">
        <div class="field">
          <label>Title</label>
          <input v-model="f.title" />
        </div>
        <div class="field">
          <label>Description <span class="dim">— what is this agent for? Shown to the other agents of the project.</span></label>
          <input v-model="f.description" data-description maxlength="500" placeholder="e.g. Reviews merge requests and hands findings to the coder" />
        </div>
        <div v-if="scheduled" class="field">
          <label for="edit-task">Task <span class="dim">— what the agent does at each run</span></label>
          <textarea id="edit-task" v-model="f.prompt" class="task" data-edit-task required :aria-invalid="taskMissing ? 'true' : null"
            aria-describedby="edit-task-hint"></textarea>
          <small id="edit-task-hint" class="hint" :class="{ warn: taskMissing }" data-edit-task-hint>{{ taskMissing ? 'A scheduled session needs a task.' : 'Applies from the next scheduled run; a run in progress keeps its task.' }}</small>
          <div v-if="taskConflict" ref="conflictNotice" tabindex="-1" class="conflict" role="alert" data-edit-task-conflict>
            <p>The task was changed elsewhere after you opened this dialog.</p>
            <div class="conflict-actions">
              <button type="button" data-edit-task-take @click="takeNewTask">Use the new task</button>
              <button type="button" data-edit-task-keep @click="keepMyTask">Keep my text</button>
            </div>
          </div>
        </div>
        <!-- Unlike the task, the system prompt is not patched into the template: the hub refuses
             it with the other runtime settings, and Duplicate carries it over editable. -->
        <SystemPromptField v-model="f.systemPrompt" :readonly="scheduled"
          readonly-hint="Fixed for a scheduled session — duplicate the session to change it." />
        <div class="field last"><label>Project</label><select v-model="f.projectId" :disabled="secretOpen"><option value="">No project</option><option v-for="project in projects" :key="project.id" :value="project.id">{{ project.name }}</option></select></div>
        <div class="field last toggle-field">
          <label>Auto approve <span class="dim">— run tools without asking</span></label>
          <button type="button" class="toggle" role="switch" data-auto-approve
                  :aria-checked="f.autoApprove ? 'true' : 'false'" :class="{ on: f.autoApprove }"
                  @click="f.autoApprove = !f.autoApprove">
            <span class="knob"></span>
            <span class="toggle-label">{{ f.autoApprove ? 'On' : 'Off' }}</span>
          </button>
          <p v-if="f.autoApprove && f.runAsRoot" class="warn">
            With <b>Run as root</b> the agent may run any command as root in this container,
            unattended. Only do this for a container you would hand over anyway.
          </p>
        </div>
      </div>
      <AutoDeleteCard v-model="autoDelete" :scheduled="scheduled" :session="session" />
      <template v-if="!scheduled">
        <AgentDecisionCard v-model:agent="f.agent" v-model:auth-mode="f.authMode"
          v-model:open-claw-api-key-source="f.openClawApiKeySource" v-model:credential-id="f.credentialId"
          v-model:model-endpoint-url="f.modelEndpointUrl" v-model:model-name="f.modelName"
          :accounts="providerAccounts" :mode="session.mode"
          :legacy-auth-mode="session.authMode" :credential-status="credentialStatus" :options="agentChoices" />
        <div v-if="!['ApiKey', 'CustomEndpoint'].includes(f.authMode)" class="card sect toggle-field failover-field">
          <label>Switch account automatically at usage limit <span class="dim">— move to another stored login when this one is used up</span></label>
          <button type="button" class="toggle" role="switch" data-account-failover
                  :aria-checked="f.accountFailover !== 'off' ? 'true' : 'false'" :class="{ on: f.accountFailover !== 'off' }"
                  @click="f.accountFailover = f.accountFailover === 'off' ? 'auto' : 'off'">
            <span class="knob"></span>
            <span class="toggle-label">{{ f.accountFailover !== 'off' ? 'On' : 'Off' }}</span>
          </button>
          <p class="note failover-note">Applies at once. Off keeps the session on its account when that hits a limit; the hub still marks the account so new sessions avoid it.</p>
        </div>
      </template>

      <McpSection v-if="!scheduled || selectedProject?.mcpServers?.length" :project="selectedProject" :project-only="scheduled" :servers="savedMcpServers" v-model:selected="selectedMcpIds" v-model:url="ephemeralUrl"
        v-model:name="ephemeralName" v-model:save-to-library="ephemeralSaveToLibrary" v-model:json="f.mcpConfigJson" />
      <DeveloperSettings ref="developer" :connected="connected" :note="developerNote({ repos, secrets: chosen, unattended: automated, scheduled })">
        <div class="card sect" data-edit-secrets>
        <InlineSecret v-if="secretsLoaded && !scheduled && sessionCapabilities(session).canManage && !session.sharedBy" v-model:open="secretOpen"
          :project="selectedProject" :chosen="chosen" :disabled="busy" @created="secretCreated" />
        <SecretGrantsPicker :scheduled="scheduled" v-model="selectedGrants" v-model:selected="selectedSecrets" :selectable="secrets.map(s => s.id)"
          :in-project="!!selectedProject" :options="storedSecrets" :effective="session.effectiveSecrets || []" />
        <SecretConflictNote :secrets="chosen" />
        </div>
        <div v-if="!scheduled" class="card sect">
          <label>Repositories</label>
          <RepoPicker v-model="repos" @connected="connected = $event" @listed="listedRepos.push($event)" />
          <RepositorySettings v-if="repos.length" v-model="useSettings" :several="repos.length > 1" :agent="f.agent" />
        </div>
        <div v-else-if="repos.length" class="card sect">
          <label>Repositories</label>
          <RepositorySettings v-model="useSettings" :several="repos.length > 1" :agent="f.agent" note="Applies from the next run." />
        </div>
        <div class="card sect">
          <label>Git access</label>
          <GitPatPicker v-if="!scheduled" v-model="selectedGitPats" :options="gitPats" />
          <CommitTrailer v-model="f.commitTrailer" />
        </div>
        <div v-if="automated && !scheduled" class="card sect">
          <div>
            <p class="policy-note">Automation is default-deny. Add one entry per line; empty fields allow nothing.</p>
            <p v-if="f.agent === 'Claude'" class="policy-note" data-claude-command-semantics>
              Claude shell entries become exact native Bash rules; metacharacters, globs, and compound commands are rejected. Deliberate native Bash(...) patterns belong under built-in tools.
            </p>
            <div class="field">
              <label>Built-in tools and patterns</label>
              <textarea v-model="f.allowedToolsRaw" data-policy="allowedTools" :placeholder="toolsPlaceholder(f.agent)" />
            </div>
            <div class="field">
              <label>Full MCP tool names and patterns</label>
              <textarea v-model="f.allowedMcpToolsRaw" data-policy="allowedMcpTools" placeholder="mcp__docs__search\nmcp__git__*" />
            </div>
            <div class="field" v-if="f.agent !== 'Cursor'">
              <label>{{ f.agent === 'Claude' ? 'Exact shell commands' : 'Shell command prefixes' }}</label>
              <textarea v-model="f.allowedCommandsRaw" data-policy="allowedCommands" :placeholder="commandsPlaceholder(f.agent)" />
            </div>
          </div>
        </div>
        <div class="card sect">
          <label>Automatic runtime image updates
            <select v-model="f.autoUpdateRuntimeImages">
              <option value="default">Deployment default</option>
              <option :value="true">On when safe</option>
              <option :value="false">Off</option>
            </select>
          </label>
        </div>
      </DeveloperSettings>
      <details v-if="!scheduled" class="more" data-edit-more>
        <summary>More options <span class="dim">— container image, CPU and memory, root</span></summary>
        <div class="card sect">
          <div class="field"><label>Container image</label><input data-image v-model="f.image" class="mono" placeholder="default agent image" /></div>
          <SessionResourceFields v-model="resources" :session="session" />
          <label class="check">
            <input data-root type="checkbox" v-model="f.runAsRoot" />
            <span><b>Run as root</b> — install tools via apt, npm&nbsp;-g, …</span>
          </label>
        </div>
      </details>

      <!-- One footer that stays in view (#684 review): Save, Cancel, the restart choice and one note
           on when the changes apply. Before, two notes disagreed ("next agent turn" beside "the next
           time the session is paused and resumed"), and the restart card sat far above Save. -->
      <div class="row footer">
        <p v-if="error" class="err" role="alert" data-edit-error>{{ error }}</p>
        <label v-if="offerRestart" class="check restart-choice" data-resources-restart>
          <input type="checkbox" v-model="restartNow" data-resources-restart-now />
          <span><b>Restart now to apply the new {{ restartWhat }}.</b> A turn in progress is interrupted; the conversation continues.</span>
        </label>
        <p v-if="secretWait" class="warn wait" role="status" data-secret-wait>{{ secretWait }} <button type="button" @click="showSecrets">Show secrets</button></p>
        <button class="primary" data-submit :disabled="busy || secretOpen || secretClash || taskMissing || taskConflict || !!(f.scheduledBrowser && sitesConflict)" @click="save">{{ busy ? (offerRestart && restartNow ? 'Saving and restarting…' : 'Saving…') : (offerRestart && restartNow ? 'Save and restart' : 'Save changes') }}</button>
        <button @click="$emit('close')">Cancel</button>
        <span v-if="timingNote" class="dim note-inline" data-save-timing :data-resources-next-start="nextStartNote ? '' : null">{{ timingNote }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: var(--overlay); display: flex; align-items: flex-start; justify-content: center; padding: 24px; overflow-y: auto; z-index: 50; }
.modal { width: 620px; max-width: 100%; background: var(--panel); border: 1px solid var(--border-2); border-radius: var(--radius-lg); padding: 22px; }
.embed-inner { max-width: 720px; }
.general { margin: 0 0 16px; }
.form-title { font-size: 20px; margin: 0 0 6px; }
.note { color: var(--muted-2); font-size: 12px; line-height: 1.5; margin: 0 0 16px; }
.sect { padding: 18px 20px; margin-bottom: 16px; }
.field.last { margin-bottom: 0; }
.dim { color: var(--faint); font-weight: 400; }
.mono { font-family: var(--mono); font-size: 13px; }
.task { font-family: var(--ui); font-size: 14px; min-height: 90px; }
.hint { display: block; margin-top: 6px; color: var(--muted-3); font-size: 12px; }
.hint.warn { margin-top: 6px; color: var(--warn); }
.conflict { margin-top: 10px; padding: 10px 12px; border: 1px solid var(--warn); border-radius: var(--radius); font-size: 12px; line-height: 1.5; color: var(--text); }
.conflict p { overflow-wrap: anywhere; margin: 0 0 8px; }
.conflict-actions { display: flex; flex-wrap: wrap; gap: 8px; }
/* Focus moved by Tab stays above the sticky footer (#728 review). */
.embed-inner :deep(:is(input, select, textarea, button, summary)), .modal :deep(:is(input, select, textarea, button, summary)) { scroll-margin-bottom: 72px; }
.policy-note { margin: 0 0 12px; color: var(--muted-2); font-size: 12px; line-height: 1.5; }
.check { display: flex; align-items: flex-start; gap: 10px; margin: 4px 0 0; font-size: 13px; color: var(--text); cursor: pointer; }
.check input { width: auto; margin-top: 2px; }
.more { margin-bottom: 16px; }
.more > summary { min-height: 44px; font-weight: 600; line-height: 44px; cursor: pointer; }
.more > summary:focus-visible { outline: 2px solid var(--accent); }
.footer .wait { flex-basis: 100%; margin: 0; }
.row { position: sticky; bottom: 0; background: var(--bg); padding-top: 8px; display: flex; align-items: center; gap: 10px; padding-bottom: 8px; }
.note-inline { font-size: 12px; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
.warn { margin: 10px 0 0; font-size: 12px; line-height: 1.5; color: var(--warn); }
.toggle-field { margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--border); }
.failover-field { margin-top: 0; border-top: none; }
.failover-note { margin: 10px 0 0; }
.toggle { display: inline-flex; align-items: center; gap: 10px; width: auto; padding: 5px 14px 5px 6px; border: 1px solid var(--border-2); border-radius: 999px; background: none; font-size: 12px; color: var(--muted-3); }
.toggle:hover { background: var(--hover); }
.toggle .knob { width: 30px; height: 17px; padding: 2px; border-radius: 999px; background: var(--border-3); transition: background .15s; }
.toggle .knob::after { content: ''; display: block; width: 13px; height: 13px; border-radius: 50%; background: var(--panel); transition: transform .15s; }
.toggle.on { border-color: var(--warn); color: var(--warn); }
.toggle.on .knob { background: var(--warn); }
.toggle.on .knob::after { transform: translateX(13px); }
.toggle-label { font-weight: 700; }
.footer { flex-wrap: wrap; border-top: 1px solid var(--border); }
.footer .err, .restart-choice { flex-basis: 100%; margin: 0; }
.restart-choice span { font-size: 12px; line-height: 1.5; }
@media (pointer: coarse), (max-width: 760px) {
  .conflict-actions button, .embed-inner :deep(:is(button, select, input:not([type="checkbox"]):not([type="radio"]))) { min-height: 44px; }
}
@media (max-width: 760px) {
  .row button { min-height: 44px; }
  .row { align-items: stretch; flex-wrap: wrap; }
  .note-inline { flex-basis: 100%; }
}
</style>
