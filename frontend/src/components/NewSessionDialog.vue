<script setup>
import CommitTrailer from "./CommitTrailer.vue"
import RepositorySettings from "./RepositorySettings.vue"
import { usedByDefault, useRepositoryChoices } from "../lib/repository-settings.js"
import RoutineBrowserField from './RoutineBrowserField.vue'
import { browserZone } from '../lib/schedule.js'
import RoutineFields from './RoutineFields.vue'
import { auth, config } from '../auth.js'
import ComposerFilePicker from './workspace/ComposerFilePicker.vue'
import ChatAttachments from './ChatAttachments.vue'
import { attachmentFingerprint, attachmentType, composerFiles, pasteAttachments, validateAttachmentBatch } from '../lib/attachments.js'
import { keepStart, discardStart } from '../lib/start-blobs.js'
import { EXAMPLES, RULES, ruleConflicts, rulesPrompt, scheduleWords, systemPromptError, titleFrom, withRules } from '../lib/new-task.js'
import { ref, computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, watch, nextTick, useId } from 'vue'
import { api } from '../api.js'
import { settingsPath } from '../lib/routes.js'
import { watchResume } from '../lib/reconnect.js'
import {
  agentOptions, agentPayload, buildEphemeralApiSources, defaultAgentForm, defaultPolicy, ephemeralNameFromUrl,
  filterAgentOptions, gitPatIdsPayload, gitPatOptions, gitPatSelectionFor, policyFromForm,
  policyPayload, toolsPlaceholder, commandsPlaceholder, authLabel, authOptions, credentialReadiness, defaultBilling, supportsCustomEndpoint
} from '../lib/agent.js'
import { autoDeleteForm, autoDeletePayload } from '../lib/expiry.js'
import McpSection from './McpSection.vue'
import GlossaryTerm from './GlossaryTerm.vue'
import { errorField } from '../lib/error-field.js'
import { developerNote } from '../lib/developer-note.js'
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
import { notify } from '../lib/toasts.js'
import { leaveKey, startSession, takeKey } from '../lib/session-start.js'

// started: a start that Cancel came too late for; the session exists, the page stays.
const emit = defineEmits(['project-updated', 'close', 'created', 'started', 'touched'])
// initialPrompt/initialMode/initialSchedule/initialTitle/initialScheduleHint: a task handed over by the getting-started guide (#692, #700).
const props = defineProps({ entry: { type: Object, default: () => ({}) }, embedded: { type: Boolean, default: false }, projects: { type: Array, default: () => [] }, initialPrompt: { type: String, default: '' }, initialMode: { type: String, default: '' }, initialSchedule: { type: String, default: '' }, initialTitle: { type: String, default: '' }, initialScheduleHint: { type: String, default: '' } })

const ids = useId()
const repos = ref([])
// Whether the repository's own agent settings start with the session. Null until the person decides.
const settingsChoice = ref(null)
const { choices: settingsChoices, offUnlessChosen, read: readSettingsChoices } = useRepositoryChoices(() => api.repositorySettings(), () => api.sessionDefaults())
const listedRepos = ref([])
const useSettings = computed({
  get: () => settingsChoice.value ?? usedByDefault(repos.value, settingsChoices.value, listedRepos.value, offUnlessChosen.value),
  set: value => { settingsChoice.value = value }
})
// Another repository is another question; the answer for the first one says nothing about it.
watch(() => repos.value.map(repo => repo.url).join('\n'), () => { settingsChoice.value = null; void readSettingsChoices() })
onMounted(() => void readSettingsChoices())
const developer = ref(null)
const connected = ref(false)
const credentialStatus = ref({})
// Stored provider logins per agent, shown in the card from the first one.
const providerAccounts = ref({})
// Stored git PATs; all ticked by default, which sends null = "every token, as before".
const gitPats = computed(() => gitPatOptions(credentialStatus.value))
const selectedGitPats = ref([])
// The list is read again when the person comes back from the Connections settings. What they chose
// here stays; only a server that was not in the list before starts with its default.
watch(gitPats, (options, before) => {
  const known = new Set(before.map(pat => pat.host))
  selectedGitPats.value = options.filter(pat => known.has(pat.host) ? selectedGitPats.value.includes(pat.id) : gitPatSelectionFor(null, options).includes(pat.id)).map(pat => pat.id)
})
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
  mode: props.initialMode === 'Scheduled' || props.entry.routine ? 'Scheduled' : 'Interactive',
  uiMode: preferredUi(),
  prompt: props.initialPrompt,
  systemPrompt: '',
  timeZone: browserZone(),
  schedule: props.initialSchedule || '0 6 * * 1-5',
  projectId: props.entry.projectId || '',
  mcpConfigJson: '',
  ...defaultAgentForm(),
  modelEffort: '',
  credentialId: '',
  image: '',
  commitTrailer: null,
  runAsRoot: false,
  autoApprove: false,
  uploadSites: '',
  scheduledBrowser: false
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
// Start waits for both, and the closed section would not say why.
const secretWait = computed(() => secretOpen.value ? 'Save or cancel the new secret first.' : secretClash.value ? 'Two of the chosen secrets do not fit together.' : '')
const needsPrompt = computed(() => form.value.mode !== 'Interactive')
const needsSchedule = computed(() => form.value.mode === 'Scheduled')
// A scheduled session can only count from its start; the card disables the other basis, and
// the value follows so the backend is never sent a combination it refuses.
watch(needsSchedule, scheduled => { if (scheduled) autoDelete.value = { ...autoDelete.value, from: 'start' } })
// "As a routine" is Scheduled. "Work on its own" is Autonomous, a choice of now only.
const onItsOwn = ref(false)
watch(onItsOwn, value => { if (!needsSchedule.value) form.value.mode = value ? 'Autonomous' : 'Interactive' })
// Coming back to a half-written task through "New routine" or a project's + asks for just that much.
watch(() => props.entry, entry => {
  if (entry.projectId) form.value.projectId = entry.projectId
  if (entry.routine) setWhen(true)
})
function setWhen(routine) { form.value.mode = routine ? 'Scheduled' : onItsOwn.value ? 'Autonomous' : 'Interactive' }
// A routine has a browser only when it is switched on for it. No example is offered that needs one it lacks.
const browserReady = computed(() => config.browserEnabled !== false)
const usableExamples = computed(() => EXAMPLES.filter(example => !example.browser || (needsSchedule.value ? form.value.scheduledBrowser : browserReady.value)))
const EXAMPLES_SHOWN = 4
const tickedRules = ref(RULES.map(rule => rule.key))
const rulesText = computed(() => rulesPrompt(tickedRules.value, needsSchedule.value))
const conflicts = computed(() => needsSchedule.value ? ruleConflicts(form.value.prompt, tickedRules.value) : [])
// An example takes the place of what was written; the text it replaced can be had back until the
// person writes on. Looking through several examples keeps the first text, not the last example.
const replaced = ref('')
// The example the text came from, also after its [parts] were filled in.
const startedFrom = ref('')
const isExample = text => EXAMPLES.some(example => example.text === text)
async function useExample(text) {
  const before = form.value.prompt
  if (before === text) return
  if (before.trim() && !isExample(before)) replaced.value = before
  form.value.prompt = text
  startedFrom.value = text
  fromExample.value = true
  await nextTick()
  selectPlaceholder()
}
// The repository is chosen further down; without this line an example about code starts without any.
const wantsRepository = computed(() => !repos.value.length && !!form.value.prompt.trim() && EXAMPLES.some(example => example.code && example.text === startedFrom.value))
// An emptied box is a new start: what is written next has nothing to do with the example.
watch(() => form.value.prompt, text => { if (!text.trim()) startedFrom.value = '' })
function undoExample() { form.value.prompt = replaced.value; replaced.value = ''; startedFrom.value = ''; taskBox.value?.focus() }

// What the page is about to do, next to the button that does it: on a phone all of it is below the
// screen. Each part leads to where it is changed.
const whenSummary = computed(() => needsSchedule.value ? scheduleWords(form.value.schedule) || 'No time chosen' : onItsOwn.value ? 'Now, on its own' : 'Now')
// Two different things in one line: what the hub enforces for a tool, and what the agent is only asked to
// do. "Asks before 4 things" beside a ticked Auto approve read as a promise the hub does not keep (#857).
const rulesSummary = computed(() => {
  const n = tickedRules.value.length
  const tools = form.value.autoApprove ? 'Auto approve' : needsPrompt.value ? 'Only allowed tools' : 'Asks for every new tool'
  return `${tools} · ${n || 'no'} ${needsSchedule.value ? 'do-not' : 'ask-first'} rule${n === 1 ? '' : 's'}`
})
const agentSummary = computed(() => `${agentChoices.value.find(o => o.value === form.value.agent)?.label || form.value.agent}, ${form.value.authMode === 'CustomEndpoint' ? 'own endpoint' : authLabel(form.value.authMode).replace('Subscription', 'subscription')}${form.value.authMode === 'ApiKey' ? ', charged per use' : ''}`)
const page = ref(null)
// Several selectors are tried in turn: one list would find whichever stands first on the page.
async function jump(to) {
  const target = to instanceof Element ? to : [to].flat().map(selector => page.value?.querySelector(selector)).find(Boolean)
  // Whatever it is in has to be open first: a hidden field takes no focus.
  if (target?.closest('[data-developer]')) developer.value?.show()
  if (target?.closest('[data-new-more]')) moreOpen.value = true
  const own = target?.closest('details:not([data-new-more])')
  if (own) own.open = true
  await nextTick()
  target?.scrollIntoView({ block: 'center' })
  target?.focus({ preventScroll: true })
}
function showError() {
  const field = errorField(page.value, error.value)
  if (field) void jump(field)
}
const toBilling = () => jump(['[data-auth-option][aria-pressed="true"]', '[data-auth-option]'])
const gitAccess = computed(() => {
  if (!gitPats.value.length) return statusKnown.value ? 'No access token is stored.' : ''
  const chosen = gitPats.value.filter(pat => selectedGitPats.value.includes(pat.id))
  return chosen.length ? `This session can use your Git tokens for ${chosen.map(pat => pat.host).join(', ')}.` : 'This session gets none of your Git tokens.'
})
watch(() => [form.value.agent, form.value.authMode, form.value.credentialId, form.value.modelName], (now, before) => {
  if (now.some((value, i) => value !== before[i])) form.value.modelEffort = ''
})
const uiHint = computed(() => UI_OPTIONS.find(u => u.key === form.value.uiMode)?.hint)

// Asked again on every return to the page, so a slow first answer can arrive after a newer one. It must
// not win: it may not know the login stored since, and the billing would change to the API key. Both
// answers are applied at once, because the billing follows from the two together.
let loginsAsked = 0
async function loadLogins() {
  const mine = ++loginsAsked
  const [status, accounts] = await Promise.allSettled([(async () => api.getCredentialStatus())(), (async () => api.listProviderAccounts())()])
  if (mine !== loginsAsked) return
  // Without a status readiness stays advisory; without accounts one login needs no choice.
  if (accounts.status === 'fulfilled') providerAccounts.value = accounts.value || {}
  if (status.status === 'fulfilled') { credentialStatus.value = status.value; statusKnown.value = true }
}
// Connections opens in a second tab. Without this a login or token stored there would be missing here.
const stopResume = watchResume(() => { void loadLogins() })
onBeforeUnmount(stopResume)

const loadingDefaults = ref(true)
onMounted(async () => {
  try { form.value.autoApprove = (await api.sessionDefaults()).autoApprove === true }
  catch { /* If the default is unavailable, show and submit an explicit opt-out. */ }
  finally { loadingDefaults.value = false }
})

onMounted(async () => {
  await loadLogins()
  try {
    agentChoices.value = filterAgentOptions((await api.getAllowedAgents())?.agents)
    if (!busy.value) followAllowed()
  } catch { /* keep full catalog if the allowlist endpoint is unavailable */ }
  await loadLibrary()
})
// The agent of the page, unless this hub does not allow it. Not while a start is under way: what was
// next to the button at the click is what starts, or nothing does.
const allowed = agent => agentChoices.value.some(option => option.value === agent)
function followAllowed() {
  if (!allowed(form.value.agent) && agentChoices.value[0]) form.value.agent = agentChoices.value[0].value
}
async function loadLibrary() {
  try { savedMcpServers.value = await api.mcpServers() } catch { /* library is optional */ }
  try {
    storedSecrets.value = (await api.listSecrets()) || []
    secretsLoaded.value = true
  } catch { /* older backend: no secrets */ }
}
// The page stays alive behind the others (App.vue), so the lists are read again on the way back. What
// is gone by then is no longer chosen; a selection that was the project's whole one stays that.
let away = null
onDeactivated(() => {
  // A typed secret does not wait in a page nobody looks at.
  secretOpen.value = false
  away = { whole: !!selectedProject.value && secrets.value.length === selectedSecrets.value.length }
})
onActivated(async () => {
  if (!away) return
  const { whole } = away
  away = null
  void loadLogins()
  await loadLibrary()
  const ids = new Set(storedSecrets.value.map(secret => secret.id)), servers = new Set(savedMcpServers.value.map(server => server.id))
  selectedSecrets.value = whole ? secrets.value.map(secret => secret.id) : selectedSecrets.value.filter(id => ids.has(id))
  selectedGrants.value = selectedGrants.value.filter(grant => ids.has(grant.secretId))
  selectedMcpIds.value = selectedMcpIds.value.filter(id => servers.has(id))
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
// Until the person picks a billing, the agent and what is stored for it decide: with only an API key stored,
// "Subscription" led into a sign-in they do not need.
const billingChosen = ref(false)
const storedBilling = () => defaultBilling(form.value.agent, credentialStatus.value, providerAccounts.value)
watch([() => form.value.agent, credentialStatus, statusKnown, providerAccounts], () => {
  if (statusKnown.value && !billingChosen.value && !busy.value) Object.assign(form.value, storedBilling())
})
function chooseBilling(authMode) {
  // The card also calls this by itself, when the newly chosen agent has no own endpoint.
  billingChosen.value = !(form.value.authMode === 'CustomEndpoint' && !supportsCustomEndpoint(form.value.agent))
  Object.assign(form.value, billingChosen.value || !statusKnown.value ? { authMode } : storedBilling())
}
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

// How far a start is (#946). Until the session request leaves, Cancel stops it: 'preparing'. After that the
// hub starts the session whatever this page does: 'sent', and once Cancel was pressed 'late', then
// { session, uiMode }. The page then says so, instead of closing over an agent that works unseen.
const attachments = ref([])
const storageWarning = ref(false)
// Until Start, even a browser with IndexedDB holds the draft only in this tab.
watch(() => attachments.value.some(item => item.file), (selected, _, cleanup) => {
  if (!selected) return
  const warn = event => {
    event.preventDefault()
    event.returnValue = true
  }
  window.addEventListener('beforeunload', warn)
  cleanup(() => window.removeEventListener('beforeunload', warn))
})
let attachmentKey = 0
function dragFiles(event) {
  if (!event.dataTransfer?.types.includes('Files')) return
  event.preventDefault()
  if (event.type === 'drop') addFiles(event.dataTransfer.files)
}
function addFiles(list, pasted = false) {
  if (busy.value || !list?.length) return
  if (needsSchedule.value) { error.value = 'Attachments are available for one-time tasks only.'; return }
  const { accepted, errors } = validateAttachmentBatch(composerFiles(list, pasted), attachments.value)
  if (accepted.length) {
    try { storageWarning.value = !auth.startOwner || !globalThis.indexedDB }
    catch { storageWarning.value = true }
  }
  for (const file of accepted) attachments.value.push({
    key: String(++attachmentKey), file, fingerprint: attachmentFingerprint(file),
    name: file.name, size: file.size, mimeType: attachmentType(file), state: 'ready'
  })
  for (const { file, message } of errors) attachments.value.push({
    key: String(++attachmentKey), name: file?.name || 'Files', error: message, state: 'failed', validationError: true
  })
  emit('touched')
}
function removeFile(key) { attachments.value = attachments.value.filter(row => row.key !== key) }

const start = ref('')
const started = computed(() => typeof start.value === 'object' ? start.value : null)
let attempt = null
// Kept until the hub has said what became of the start: pressed again, it is the same start and not a second one.
let startKey = null
onBeforeUnmount(() => { if (startKey) leaveKey(startKey) })
const answerLost = ref(false)
function cancel() {
  if (start.value === 'late') return
  if (start.value === 'sent') { start.value = 'late'; return }
  if (attempt) attempt.cancelled = true
  attachments.value = []
  emit('close')
}
const startNote = computed(() => answerLost.value ? `The connection was lost. Checking whether the ${needsSchedule.value ? 'routine was saved' : 'session has started'}…`
  : start.value === 'late'
  ? needsSchedule.value ? 'Too late to cancel: the routine is being saved. You can open it here in a moment and delete it there.'
    : 'Too late to cancel: the session is already starting. You can open it here in a moment and stop it there.'
  : started.value ? needsSchedule.value ? `The routine “${started.value.session.title}” was saved. Open it to change or delete it.`
    : started.value.session.waitingForFiles ? 'The session was created. Open it to check the file transfer.'
    : `“${started.value.session.title}” has started and the agent can already be working. Open it to stop or delete it.` : '')

// Only a definite answer uses the key up; then the next press is a new start.
async function failedStart(e) {
  const button = needsSchedule.value ? 'Save routine' : 'Start task'
  if (e.unanswered) return `${e.message} ${e.code === 'creation_unsettled' ? '' : 'It is not known whether this was started. '}Press ${button} again: the same start never counts twice.`
  if (!e.settled) return String(e.message || e)
  const key = startKey
  startKey = null
  if (attachments.value.length && e.code !== 'creation_changed') {
    void discardStart(auth.startOwner, key)
    if ([404, 405].includes(e.status)) return 'Update the hub to start tasks with files. Nothing was started.'
  }
  if (e.code !== 'creation_changed') return String(e.message || e)
  // The start before this one had arrived after all, and the form was changed since.
  const earlier = await api.createdSession(key).catch(() => null)
  emit('started')
  return `The start before had arrived after all${earlier?.title ? `: “${earlier.title}” is in your list` : ''}. Your changes were not started. Press ${button} again to start them as well.`
}

async function submit() {
  error.value = ''
  if (attachments.value.length && (needsSchedule.value || attachments.value.some(item => item.error))) {
    error.value = needsSchedule.value ? 'Remove attachments or choose a one-time task.' : 'Remove the files marked with an error before starting.'
    return
  }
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
  const tooLong = systemPromptError(form.value.systemPrompt, rulesText.value)
  if (tooLong) {
    error.value = tooLong
    void jump('[data-system-prompt]')
    return
  }
  if (form.value.mcpConfigJson.trim()) {
    try { JSON.parse(form.value.mcpConfigJson) }
    catch { error.value = 'MCP config is not valid JSON.'; void jump('[data-mcp-config]'); return }
  }
  if (creatingProject.value && (!newProjectName.value.trim() || newProjectName.value.trim().length > 80)) {
    error.value = 'Invalid project name or color.'
    return
  }
  busy.value = true
  start.value = 'preparing'
  const mine = attempt = { cancelled: false }
  try {
    // Taken whole before the first wait: creating the project takes a while, and a list or a login that
    // arrives meanwhile must not change the agent or the billing that stood next to the button.
    const uiMode = form.value.uiMode
    const remember = repos.value.length > 0 && settingsChoice.value !== null
    const request = JSON.parse(JSON.stringify({
      title: form.value.title.trim() || titleFrom(form.value.prompt) || 'Session',
      description: form.value.description.trim() || null,
      mode: form.value.mode,
      // The runtime transport, not the surface: always the PTY. Chat mode ran Claude headless,
      // which took the CLI's own /login and menus and the Terminal tab with it (#114); the
      // preference only picks the view that opens first.
      uiMode: 'terminal',
      ...agentPayload(form.value),
      ...(form.value.modelEffort ? { modelEffort: form.value.modelEffort } : {}),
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
      projectId: creatingProject.value ? null : form.value.projectId || null,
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
      repositorySettings: repos.value.length ? useSettings.value : null,
      runAsRoot: form.value.runAsRoot,
      autoApprove: form.value.autoApprove,
      scheduledBrowser: needsSchedule.value && form.value.scheduledBrowser,
      ...(needsSchedule.value && form.value.scheduledBrowser && form.value.uploadSites.trim()
        ? { routineUploadSites: form.value.uploadSites.split('\n').filter(line => line.trim()) } : {}),
      ...resourcePayload(resources.value),
      ...autoDeletePayload(autoDelete.value)
    }))
    if (request.repos.length && !remember) {
      await readSettingsChoices()
      // Cancelled while it waited: nothing has been created yet, and nothing should be.
      if (mine.cancelled) return
      // What stood next to the button at the click is the limit. A late answer can leave them out, never bring them in.
      request.repositorySettings &&= usedByDefault(request.repos, settingsChoices.value, listedRepos.value, offUnlessChosen.value)
    }
    if (creatingProject.value) {
      const project = await api.createProject({ name: newProjectName.value.trim(), color: null })
      if (mine.cancelled) {
        // The page is gone, so its notice would be too.
        notify({ kind: 'info', text: `Nothing was started. The project “${project.name}” had already been created and stays.` })
        return
      }
      createdProjects.value.push(project)
      await nextTick()
      form.value.projectId = request.projectId = project.id
      projectNotice.value = 'Project “' + project.name + '” was created. It stays saved if the session cannot start; retry using this selected project.'
    }
    if (!allowed(request.agent)) {
      const label = agentOptions.find(option => option.value === request.agent)?.label || request.agent
      const next = agentChoices.value[0]
      throw new Error(`${label} is not available on this hub, so nothing was started.` + (next ? ` ${next.label} is selected now. Check the agent and the billing, then start again.` : ''))
    }
    startKey ??= takeKey()
    const files = attachments.value.map(({ name, mimeType, size }) => ({ name, mimeType, size }))
    if (files.length) {
      const owner = auth.startOwner
      const local = await keepStart(owner, startKey, attachments.value.map(item => item.file))
      if (local.cancelled) throw new Error('Sign in again before starting this task.')
      storageWarning.value = !local.saved
      if (mine.cancelled || owner !== auth.startOwner) {
        if (!local.existing) await discardStart(owner, startKey)
        if (!mine.cancelled) throw new Error('Sign in again before starting this task.')
        return
      }
      mine.saved = !local.existing
    }
    const session = await startSession(api, request, { key: startKey, files, routine: needsSchedule.value, onLost: () => { answerLost.value = true },
      sending: () => { if (!mine.cancelled) start.value = 'sent'; return !mine.cancelled } })
    // KeepAlive retains this form after creation. Recovery now belongs to the app.
    attachments.value = []
    startKey = null
    if (remember) void api.rememberRepositorySettings(request.repos.map(repo => repo.url), request.repositorySettings).catch(() => {})
    if (start.value === 'late') {
      start.value = { session: { title: request.title, ...session }, uiMode }
      emit('started')
    } else emit('created', session, uiMode)
  } catch (e) {
    if (mine.cancelled) {
      if (mine.saved && startKey) await discardStart(auth.startOwner, startKey)
      return
    }
    error.value = await failedStart(e)
    showError()
  } finally {
    answerLost.value = false
    if (!started.value) {
      busy.value = false
      start.value = ''
      followAllowed()
    }
  }
}
</script>

<template>
  <div :class="embedded ? 'embed' : 'overlay'" @click.self="embedded || cancel()">
    <div :class="embedded ? 'embed-inner' : 'modal'" class="new-task" ref="page"
      @input="emit('touched')" @change="emit('touched')" @click="$event.target.closest('button:not([data-new-cancel])') && emit('touched')">
      <h1 class="form-title">What should get done?</h1>
      <!-- Nothing here can be changed while it starts or after it has started; Cancel below stays. -->
      <div class="fields" :inert="busy" data-new-fields>
          <div class="task-card" @dragover="dragFiles" @drop="dragFiles">
            <label for="new-task-text">Describe it the way you would to a colleague</label>
            <small v-if="placeholders.length" class="hint" data-new-placeholders>Replace the parts in [brackets]: {{ placeholders.join(', ') }}</small>
            <p v-if="replaced" class="undo" role="status" data-example-undo>The example replaced your text. <button type="button" @click="undoExample">Undo</button></p>
            <textarea id="new-task-text" ref="taskBox" v-model="form.prompt" class="task" data-new-task @paste="pasteAttachments($event, addFiles)" @input="replaced = ''"
              :placeholder="needsPrompt ? 'What should the agent do?' : 'What should the agent do? Leave it empty to start and write in the chat.'"></textarea>
            <div v-if="!needsSchedule || attachments.length" class="answer-controls task-files">
              <ComposerFilePicker v-if="!needsSchedule" @files="addFiles" />
              <span v-if="!attachments.length">Attach files or paste an image</span>
              <ChatAttachments v-else :items="attachments" :remove="removeFile" :retry="() => {}" />
            </div>
            <small v-if="storageWarning && attachments.length" role="status">Keep this page open until all files arrive. This browser could not save a copy.</small>
            <small v-if="wantsRepository" class="hint below" role="status" data-example-repository>This example works in a repository. <button type="button" @click="jump('[data-new-repositories] input')">Choose one under Developer settings</button></small>
            <SystemPromptField v-model="form.systemPrompt" :added="rulesText" class="standing" />
            <small v-if="!browserReady" class="hint below" data-no-browser>The browser is switched off on this hub. The agent cannot click, type or sign in on web pages.</small>
          </div>
          <section class="examples" aria-labelledby="new-examples" data-examples>
            <h2 id="new-examples">Or start from an example</h2>
            <div class="example-list">
              <button v-for="example in usableExamples.slice(0, EXAMPLES_SHOWN)" :key="example.label" type="button" class="example" data-example @click="useExample(example.text)"><span>{{ example.label }}</span><span class="use" aria-hidden="true">Use</span></button>
            </div>
            <details data-more-examples>
              <summary>More examples</summary>
              <div class="example-list">
                <button v-for="example in usableExamples.slice(EXAMPLES_SHOWN)" :key="example.label" type="button" class="example" data-example @click="useExample(example.text)"><span>{{ example.label }}</span><span class="use" aria-hidden="true">Use</span></button>
              </div>
            </details>
          </section>
          <div class="names">
            <div class="field">
              <label :for="ids + '-title'">Session name</label>
              <input :id="ids + '-title'" v-model="form.title" data-new-title :placeholder="titleFrom(form.prompt) || 'First words of the task'" />
            </div>
        <div class="field">
          <div class="with-tip"><label :for="ids + '-project'">Project</label><GlossaryTerm term="project" icon /></div>
          <select :id="ids + '-project'" v-model="form.projectId" aria-label="Project" :disabled="busy || secretOpen"><option value="">No project</option><option v-for="project in allProjects" :key="project.id" :value="project.id">{{ project.name }}</option><option value="__new__">New project…</option></select>
        </div>
        <div v-if="creatingProject" class="field">
          <label for="new-project-name">Project name</label>
          <input id="new-project-name" v-model="newProjectName" maxlength="80" :disabled="busy" />
          <small class="hint">It starts without secrets. To choose some, open ⋯ on the project in the sidebar, then Project settings.</small>
        </div>
          </div>
      <div class="columns">
        <div class="left">
          <h2 class="part">Agent, billing and model</h2>
        <AgentDecisionCard v-model:agent="form.agent" :auth-mode="form.authMode" @update:auth-mode="chooseBilling"
          :open-claw-api-key-source="form.openClawApiKeySource" @update:open-claw-api-key-source="billingChosen = true; form.openClawApiKeySource = $event" v-model:credential-id="form.credentialId"
          @account-chosen="billingChosen = true"
          v-model:model-endpoint-url="form.modelEndpointUrl" v-model:model-name="form.modelName" v-model:model-effort="form.modelEffort"
          :accounts="providerAccounts"
          :mode="form.mode" :credential-status="credentialStatus" :options="agentChoices" />
        </div>
        <div class="right">
          <fieldset>
            <legend>When</legend>
            <div class="when">
              <button type="button" :aria-pressed="needsSchedule ? 'false' : 'true'" data-when="now" @click="setWhen(false)">Now</button>
              <button type="button" :aria-pressed="needsSchedule ? 'true' : 'false'" data-when="routine" @click="setWhen(true)">As a routine</button>
            </div>
            <RoutineFields v-if="needsSchedule" v-model:schedule="form.schedule" v-model:time-zone="form.timeZone" class="routine-fields">
              <small v-if="initialScheduleHint && form.schedule === initialSchedule && form.timeZone === browserZone()" class="hint" data-new-schedule-local>{{ initialScheduleHint }}</small>
            </RoutineFields>
            <RoutineBrowserField v-if="needsSchedule" v-model="form.scheduledBrowser" v-model:sites="form.uploadSites" :auto-approve="form.autoApprove" :own-image="!!form.image.trim()" />
          </fieldset>
        <p v-if="unattendedBlocked" class="warn unattended" data-new-unattended-login>{{ needsSchedule ? 'This routine' : 'A task on its own' }} cannot start with the billing chosen here.<template v-if="readyAlternative"> Your saved {{ sourceName(readyAlternative) }} would work: choose it under the agent’s billing.</template>
          <button type="button" class="to-billing" data-open-billing @click="toBilling">Choose agent and billing</button></p>
          <fieldset data-new-rules tabindex="-1">
            <legend>{{ needsSchedule ? 'Tell the agent not to' : 'Tell the agent to ask before it' }}</legend>
            <!-- Said, never decided: unticking a rule by itself would undo a choice nobody saw change. -->
            <p v-for="conflict in conflicts" :key="conflict.key" class="conflict" role="status" :data-rule-conflict="conflict.key">Your task asks the agent to “{{ conflict.word }}”, and the rule below tells it not to {{ conflict.act }}. Untick the rule if this routine should.</p>
            <label v-for="rule in RULES" :key="rule.key" class="rule"><span>{{ needsSchedule ? rule.act : rule.label }}</span>
              <input v-model="tickedRules" type="checkbox" :value="rule.key" :data-rule="rule.key" /></label>
            <!-- What we ask for, not what will happen: nothing holds the agent to it. -->
            <small v-if="tickedRules.length" class="hint" data-rules-hint>{{ needsSchedule ? 'Nobody can answer during a routine. We ask the agent to skip these steps and report them. ' : '' }}An instruction to the agent, not a lock.</small>
            <small v-if="needsSchedule" class="hint" data-rules-fixed>The rules are fixed once the routine is saved. To change them later, create it again.</small>
            <details class="preview" open data-rules-preview><summary>Adds to the instructions</summary>
              <p>{{ rulesText || 'Nothing. No rule is ticked.' }}</p></details>
          </fieldset>
        </div>
      </div>
      <McpSection :project="selectedProject" :servers="savedMcpServers" v-model:selected="selectedMcpIds" v-model:url="ephemeralUrl"
        v-model:name="ephemeralName" v-model:save-to-library="ephemeralSaveToLibrary" v-model:json="form.mcpConfigJson" />
      <DeveloperSettings ref="developer" class="development" :connected="connected" :note="developerNote({ repos, secrets: chosen, unattended: needsPrompt })">
        <div class="card sect" data-new-secrets>
        <InlineSecret v-if="secretsLoaded" v-model:open="secretOpen"
          :project="selectedProject" :chosen="chosen" :disabled="busy" @created="secretCreated" />
        <SecretGrantsPicker v-model="selectedGrants" v-model:selected="selectedSecrets" :selectable="secrets.map(s => s.id)"
          :in-project="!!selectedProject" :options="storedSecrets" />
        <SecretConflictNote :secrets="chosen" />
        </div>
        <div class="card sect" data-new-repositories>
          <h3>Repositories</h3>
          <RepoPicker v-model="repos" @connected="connected = $event" @listed="listedRepos.push($event)" />
          <RepositorySettings v-if="repos.length" v-model="useSettings" :several="repos.length > 1" :agent="form.agent" />
        </div>
        <div class="card sect" data-new-git>
          <h3>Git access</h3>
          <p class="hint git-access" data-git-access>{{ gitAccess }}</p>
          <GitPatPicker v-model="selectedGitPats" :options="gitPats" />
          <!-- A second tab, so the half-written task stays in view. rel="opener" because API-key
               mode keeps its key in sessionStorage, which a tab without an opener does not get; the page is our own. -->
          <a class="to-connections" :href="settingsPath('connections')" target="_blank" rel="opener" data-open-connections>Connect Git accounts and servers<span aria-hidden="true"> ↗</span><span class="sr"> (Settings, opens in a new tab)</span></a>
          <CommitTrailer v-model="form.commitTrailer" />
        </div>
        <div v-if="needsPrompt" class="card sect">
          <div>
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
        </div>
      </DeveloperSettings>
          <details class="more" data-new-more :open="moreOpen" @toggle="moreOpen = $event.target.open">
            <summary>More options</summary>
            <div class="more-body">
              <div class="field">
                <label :for="ids + '-description'">Description <span class="dim">— what is this agent for? Shown to the other agents of the project.</span></label>
                <input :id="ids + '-description'" v-model="form.description" data-description maxlength="500" placeholder="e.g. Reviews merge requests and hands findings to the coder" />
              </div>
              <label v-if="!needsSchedule" class="check own"><input v-model="onItsOwn" type="checkbox" data-autonomous />
                <span><b>Work on its own</b>, without waiting for me. The session ends when the task is done.</span></label>
        <div class="field">
          <label>Interface</label>
          <div class="chips-box">
            <button v-for="u in UI_OPTIONS" :key="u.key" type="button" class="chip" :class="{ on: form.uiMode === u.key }"
              :aria-pressed="form.uiMode === u.key" data-ui-mode-option @click="form.uiMode = u.key">{{ u.label }}</button>
          </div>
          <small class="hint">{{ uiHint }}</small>
        </div>
      <div class="card sect">
        <label class="check">
          <input type="checkbox" v-model="form.autoApprove" :disabled="loadingDefaults" data-new-auto-approve />
          <span><b>Auto approve</b> — run tools without asking. Recommended only for non-root containers.</span>
        </label>
      </div>

      <AutoDeleteCard v-model="autoDelete" :scheduled="needsSchedule" />
      <div class="card sect" data-new-container>
        <h3>Container</h3>
        <div class="field"><label>Container image</label><input data-image v-model="form.image" class="mono" placeholder="default agent image" /></div>
        <SessionResourceFields v-model="resources" />
        <label class="check">
          <input data-root type="checkbox" v-model="form.runAsRoot" />
          <span><b>Run as root</b> — only if the task needs system packages (apt, npm&nbsp;-g, …)</span>
        </label>
      </div>

            </div>
          </details>
      </div>
      <p v-if="projectNotice" role="status" data-project-notice>{{ projectNotice }}</p>

          <div class="finish">
          <!-- In the sticky bar: above it, a refusal was far below what is on the screen, and Start task
               seemed to do nothing (#906). -->
          <p v-if="error" class="err" role="alert" data-new-error>{{ error }}</p>
          <!-- Always in the page: a live region that arrives with its text is often not read out. -->
          <p class="warn root" :class="{ none: !startNote }" role="status" data-start-note>{{ startNote }}</p>
          <!-- Here, because the two settings are far apart and Auto approve can be on by default inside
               the closed "More options". In the sticky bar it is in view wherever Root is ticked. -->
          <p v-if="form.autoApprove && form.runAsRoot" class="warn root" role="status" data-root-warning>
            Auto approve with <b>Run as root</b> lets the agent run any command as root in this container, unattended.
            <button type="button" @click="jump('[data-new-auto-approve]')">Change Auto approve</button></p>
          <p v-if="secretWait" class="warn root" role="status" data-secret-wait>{{ secretWait }} <button type="button" @click="jump('[data-new-secrets] :is(input, select, button)')">Show secrets</button></p>
          <div class="summary" role="group" aria-label="What will happen" data-new-summary>
            <button type="button" data-summary="when" @click="jump(needsSchedule ? '[data-routine-repeat]' : '[data-when=now]')">{{ whenSummary }}</button>
            <button type="button" data-summary="rules" @click="jump('[data-rule]')">{{ rulesSummary }}</button>
            <button type="button" data-summary="agent" @click="toBilling">{{ agentSummary }}</button>
          </div>
          <div class="row">
            <button v-if="started" class="primary" data-open-started @click="$emit('created', started.session, started.uiMode)">{{ needsSchedule ? 'Open routine' : 'Open session' }}</button>
            <button v-else class="primary" data-submit :disabled="loadingDefaults || busy || secretOpen || secretClash" @click="submit">{{ busy ? (needsSchedule ? 'Saving…' : 'Starting…') : needsSchedule ? 'Save routine' : 'Start task' }}</button>
            <!-- One element throughout, so that the focus stays on it. -->
            <button data-new-cancel :aria-disabled="start === 'late' ? 'true' : undefined" @click="cancel">{{ started ? 'Close' : 'Cancel' }}</button>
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
/* Tight enough that Agent and When begin on the first screen of a desktop, also with a banner and a note above. */
.form-title { margin: 4px 0 18px; font-size: clamp(30px, 4vw, 40px); font-weight: 600; line-height: 1.1; }
.columns { display: flex; flex-wrap: wrap; margin-top: 18px; gap: 28px 40px; align-items: flex-start; }
.left { flex: 3 1 440px; min-width: 0; } .right { flex: 2 1 320px; min-width: 0; display: flex; flex-direction: column; gap: 22px; }
.task-files { display: flex; align-items: center; gap: var(--composer-gap); color: var(--muted); font-size: 13px; }
.task-files :deep(button) { min-width: max(24px, var(--composer-hit)); min-height: max(24px, var(--composer-hit)); }
.task-card { padding: 18px 22px; border-radius: 20px; background: var(--panel-2); }
.task-card label, legend { margin: 0 0 12px; padding: 0; color: var(--strong); font: 600 16px/1.4 var(--ui); }
fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.fields { display: contents; }
.new-task h2 { margin: 0; color: var(--strong); font: 600 16px/44px var(--ui); letter-spacing: 0; }
.new-task .part { margin-bottom: 8px; line-height: 1.4; }
.examples { margin-top: 14px; }
.example-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(360px, 100%), 1fr)); gap: 0 40px; }
.examples summary { min-height: 44px; border-top: 1px solid var(--border); color: var(--accent); font: 600 15px/44px var(--ui); cursor: pointer; }
.names { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr)); gap: 0 20px; margin-top: 10px; }
.names label { color: var(--strong); font: 600 16px/1.4 var(--ui); }
.names :is(input, select) { min-height: 44px; font-size: 16px; }
.development { margin-top: 24px; }
/* Relative for the hidden words in it: without it they hang from the page and make it scroll as a whole. */
.to-connections { position: relative; display: inline-flex; align-items: center; min-height: 44px; margin-bottom: 8px; color: var(--accent); font-weight: 600; white-space: pre-wrap; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.use { flex: none; color: var(--accent); font-size: 15px; font-weight: 600; }
.undo { margin: 0 0 10px; color: var(--muted); font-size: 15px; } .undo button { min-height: 32px; margin-left: 6px; }
.task-card .hint { margin: 0 0 10px; } .task-card .below { margin: 10px 0 0; } .below button { min-height: 32px; }
.git-access { margin: 0 0 4px; }
.example { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; min-height: 48px; padding: 8px 0; border: 0; border-top: 1px solid var(--border); border-radius: 0; background: none; color: var(--text); font-size: 16px; font-weight: 400; text-align: left; white-space: normal; }
.example:hover { color: var(--accent); background: none; }
.when { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 4px; border-radius: 14px; background: var(--panel-2); }
.when button { min-height: 44px; border: 0; border-radius: 11px; background: none; color: var(--text); font-size: 16px; font-weight: 600; }
.when button[aria-pressed='true'] { background: var(--bg); box-shadow: 0 1px 3px var(--shadow-sm); }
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
.more-body { max-width: 760px; padding-top: 14px; } .check.own { margin: 0 0 16px; }
.sect { padding: 18px 20px; margin-bottom: 16px; }
.field.last { margin-bottom: 0; }
.chips-box { display: inline-flex; gap: 2px; background: var(--input); border: 1px solid var(--border-2); border-radius: var(--radius); padding: 3px; }
.chip { font-size: 12px; font-weight: 700; padding: 6px 14px; border-radius: 8px; border: none; background: none; color: var(--muted-3); }
.chip:hover { color: var(--text); background: none; }
.chip.on { background: var(--border-2); color: var(--strong); }
.warn.unattended { margin: 0; padding: 14px 16px; border-radius: 14px; background: var(--warn-surface); font-size: 14px; }
.warn.root { flex: 1 1 100%; padding: 8px 14px; border-radius: 12px; background: var(--warn-surface); font-size: 14px; }
.warn.root.none { display: contents; }
[data-new-cancel][aria-disabled] { opacity: .55; cursor: default; }
.warn.root button { min-height: 28px; margin-left: 6px; padding: 0 10px; font-size: 14px; }
.to-billing { display: block; min-height: 32px; margin-top: 8px; font-size: 14px; }
.new-task :deep(label:has(> :is(input[type="checkbox"], input[type="radio"]))) { min-height: 24px; align-items: center; }
/* Touch targets are 44 px (#654); the drawn chip grows rather than an invisible area, because the
   chips sit edge to edge in their box. */
@media (pointer: coarse), (max-width: 760px) {
  .chip, .more > summary { min-height: 44px; }
  .more > summary, .preview summary { min-height: 44px; line-height: 44px; }
  .to-billing, .summary button, :is(.undo, .below) button { min-height: 44px; }
  /* A checkbox is pressed through its line. */
  .new-task :deep(label:has(> :is(input[type="checkbox"], input[type="radio"]))) { min-height: 44px; }
  /* The same for every control of the form, the agent card's choices included. */
  .embed-inner :deep(:is(button, select, input:not([type="checkbox"]):not([type="radio"]))) { min-height: 44px; }
}
.hint { display: block; margin-top: 8px; color: var(--muted); font-size: 14px; }
.dim { color: var(--faint); font-weight: 400; }
.short { width: 200px; }
.task { min-height: 120px; padding: 14px 16px; border-color: transparent; border-radius: 14px; background: var(--bg); font: 17px/1.55 var(--ui); }
.policy-note { margin: 0 0 12px; color: var(--muted-2); font-size: 12px; line-height: 1.5; }
.check { display: flex; align-items: flex-start; gap: 10px; margin: 4px 0 0; font-size: 13px; color: var(--text); cursor: pointer; }
.check input { width: auto; margin-top: 2px; }
.finish { position: sticky; z-index: 2; bottom: 0; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 20px; margin-top: 18px; padding-block: 8px; border-top: 1px solid var(--border); background: var(--bg); }
.summary { display: flex; flex-wrap: wrap; gap: 0 6px; }
.summary button { min-height: 32px; padding: 0 10px; border: 0; border-radius: 8px; background: none; color: var(--accent); font-size: 14px; font-weight: 600; text-align: left; }
.summary button:hover { background: var(--soft); }
.row { flex: 1 1 340px; display: flex; align-items: center; gap: 10px; }
.row button { min-height: 52px; border-radius: 14px; font-size: 17px; } .row { justify-content: flex-end; } .row .primary { flex: 0 1 420px; }
.err { color: var(--danger); font-size: 13px; }
.warn { margin: 0; font-size: 12px; line-height: 1.5; color: var(--warn); }
/* One row on a phone: two took a sixth of the screen from the text box. */
@media (max-width: 760px) {
  .summary { flex: 1 1 100%; flex-wrap: nowrap; justify-content: space-between; gap: 0; }
  .summary button { min-width: 44px; padding-inline: 4px; font-size: 13px; line-height: 1.25; }
}
@media (max-width: 760px) {
  /* The text first and large: it is all most tasks need. */
  .form-title { margin: 0 0 16px; font-size: 28px; }
  .task-card { padding: 16px; } .task { min-height: 240px; }
}
.mono { font-family: var(--mono); font-size: 13px; }
.sect h3 { margin: 0 0 12px; color: var(--strong); font: 600 16px/1.4 var(--ui); letter-spacing: 0; }
.with-tip { display: flex; align-items: center; gap: 6px; }
.standing { margin: 12px 0 0; }
/* The page's own rule for fieldsets reaches the root of this one. */
.sect > .grants { padding: 6px 14px 10px; border: 1px solid var(--border-2); }
/* A field reached by Tab stays above the bar with Start. */
.new-task :deep(:is(input, select, textarea, button, summary, a)) { scroll-margin-bottom: 110px; }
</style>
