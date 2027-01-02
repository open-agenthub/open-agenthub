<script setup>
import ActionDialog from './ActionDialog.vue'
import { saveTime, useProgressWarnings } from '../lib/progress-warning.js'
import SessionMark from './SessionMark.vue'
import NavIcon from './NavIcon.vue'
import { readingBars } from '../lib/reading-bars.js'
import { computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import TerminalPane from './TerminalPane.vue'
import SessionWorkspace from './SessionWorkspace.vue'
import WorkspaceStream from './workspace/WorkspaceStream.vue'
import ShareSessionDialog from './ShareSessionDialog.vue'
import ContinueLocallyDialog from './ContinueLocallyDialog.vue'
import ConversationTimeline from './workspace/ConversationTimeline.vue'
import WorkspaceComposer from './workspace/WorkspaceComposer.vue'
import ApprovalDetails from './workspace/ApprovalDetails.vue'
import CliMenuNotice from './workspace/CliMenuNotice.vue'
import CliSignInNotice from './workspace/CliSignInNotice.vue'
import SessionStoppedNotice from './workspace/SessionStoppedNotice.vue'
import StopRun from './workspace/StopRun.vue'
import WorkspaceActivity from './workspace/WorkspaceActivity.vue'
import { END_KEYS, PAGE_KEYS, withApproval } from '../lib/cli-approval.js'
import { visibleText } from '../lib/visible-text.js'
import { CANCEL_KEYS, CONFIRM_KEYS, keysForAnswer, keysForOption, keysForStep, withQuestions } from '../lib/cli-menu.js'
import ConvertSessionCard from './ConvertSessionCard.vue'
import RuntimeMcpNote from './RuntimeMcpNote.vue'
import ProjectMcpNote from './ProjectMcpNote.vue'
import SecretRestartNote from './SecretRestartNote.vue'
import SessionStartupFailure from './SessionStartupFailure.vue'
import RepositoryCommandsNote from './RepositoryCommandsNote.vue'
import RepositorySettingsNote from './RepositorySettingsNote.vue'
import { couldNotLeaveOut, repositorySettingsState } from '../lib/repository-settings.js'
import { useRefusedGitProviders } from '../lib/git-sign-in.js'
import { canPause, canPushMessage, isSessionStopped, isUnattended, questionTooltip, statusLabel, statusStyle, modeLabel } from '../lib/status.js'
import { sessionCapabilities } from '../lib/access.js'
import { canConvert, convertedLabel } from '../lib/conversion.js'
import { config } from '../auth.js'
import { api, getSharedConversation } from '../api.js'
import { repoShortName, sessionRepoUrl } from '../lib/text.js'
import { fullMessageTime, shortMessageTime } from '../lib/message-time.js'
import { terminalAttachmentPaths } from '../lib/attachments.js'
import { accountLimitLabel, accountOptionLabel, accountShortLabel, accountsFor, authLabel, availableAlternatives, defaultAccountId, isAccountExhausted } from '../lib/agent.js'
import { conversationState, mergeConversationPage, toTranscriptItems } from '../lib/transcript.js'
import { agentSteps } from '../lib/work-steps.js'
import MessageQueueDialog from './workspace/MessageQueueDialog.vue'
import { useMessageQueue } from '../lib/message-queue.js'
import { FLEET_WAITING, sentEntry, stillPending, trackable } from '../lib/pending-messages.js'
import { addToDraft, chatDrafts, workspaceDrafts, workspaceSent } from '../lib/session-drafts.js'
import { permissionTitle } from '../lib/permissions.js'
import { deletesSoon, deletesWhen } from '../lib/expiry.js'
import { useClock } from '../lib/clock.js'
import { preferredUi } from '../lib/ui-preference.js'
import SecretRequestCard from './SecretRequestCard.vue'
import DecisionBanner from './DecisionBanner.vue'
import SessionAccount from './workspace/SessionAccount.vue'
import SessionModelSwitch from './workspace/SessionModelSwitch.vue'
import ProviderSwitch from './workspace/ProviderSwitch.vue'
import ControlHistory from './workspace/ControlHistory.vue'
import SessionMenu from './workspace/SessionMenu.vue'
import SessionTask from './SessionTask.vue'
import AutoApproveToggle from './workspace/AutoApproveToggle.vue'
import ComposerIconButton from './workspace/ComposerIconButton.vue'
import { notify } from '../lib/toasts.js'
import { AUTO_APPROVE_QUESTION, autoApproveWarning } from '../lib/auto-approve.js'
import { busyReason } from '../lib/model-switch.js'
import { focusableIn, trapKeydown } from '../lib/focus-trap.js'
import ConversationPanel from './workspace/ConversationPanel.vue'
import { createConversation } from '../lib/speech/conversation.js'
import { finalAnswer, lastAsked } from '../lib/speech/final-answer.js'
import { inputUnavailable } from '../lib/speech/input.js'
import { giveUp, speechSources } from '../lib/speech/sources.js'

const actionDialog = ref(null)
const progress = useProgressWarnings()
const now = useClock()
const props = defineProps({ session: Object, sharedToken: { type: String, default: null }, initialUi: { type: String, default: null },
  // No sidebar shows the session's title (collapsed to its rail), so the session bar does.
  showTitle: { type: Boolean, default: false },
  // The phone's navigation, which the bar's ☰ opens, is open.
  navigationOpen: { type: Boolean, default: false } })
const runtimeUpdateError = ref('')
const runtimeUpdating = ref(false)
const providerPending = ref(false)
const replacementPending = computed(() => providerPending.value || props.session.providerSwitchPending === true)
const runtimeUpdateConfirmation = ref(false)
const runtimeUpdateButton = ref(null)
async function updateRuntime() {
  if (runtimeUpdating.value) return
  runtimeUpdating.value = true
  runtimeUpdateError.value = ''
  runtimeUpdateConfirmation.value = false
  try { await api.updateRuntimeImage(props.session.id); emit('runtime-updated') }
  catch (error) {
    runtimeUpdateConfirmation.value = error.code === 'runtime_update_confirmation_required'
    runtimeUpdateError.value = runtimeUpdateConfirmation.value ? '' : error.message || 'Update deferred'
  }
  finally { runtimeUpdating.value = false }
}
async function pauseAndResumeRuntime() {
  if (runtimeUpdating.value) return
  const id = props.session.id
  runtimeUpdateConfirmation.value = false
  runtimeUpdating.value = true
  runtimeUpdateError.value = ''
  try {
    const updated = await progress.saveBefore('Update', version => version
      ? api.pauseAndResumeRuntimeImage(id, version) : api.pauseAndResumeRuntimeImage(id))
    // Refused over unsaved progress: the question was gone while the update ran, and with it the button
    // the focus belongs to. It comes back, so the person can wait for a save and try again.
    if (updated === null) runtimeUpdateConfirmation.value = true
    else if (updated) emit('runtime-updated')
  } catch (error) { runtimeUpdateError.value = error.message || 'Pause and resume failed' }
  finally { runtimeUpdating.value = false }
  if (!runtimeUpdateConfirmation.value) return
  await nextTick()
  runtimeUpdateButton.value?.focus()
}
const emit = defineEmits(['runtime-updated', 'navigation', 'resume', 'pause', 'edit', 'duplicate', 'converted', 'transferred'])
const localOpen = ref(false)
const capabilities = computed(() => sessionCapabilities(props.session))
const isLive = computed(() => ['Running', 'Pending'].includes(props.session?.phase))
const isStopped = computed(() => isSessionStopped(props.session))
// Reopens a browser pane the person closed; it stays offered while the pane is open because on a
// phone it is also the quickest way back to the browser from the agent.
const browserRunning = computed(() => (props.session?.browser?.phase || 'Stopped') !== 'Stopped')
// A stopped autonomous run is offered as an interactive continuation next to the plain Resume;
// the backend's own flag decides, so the card never appears where the call would answer 409.
const showConvert = computed(() => !props.sharedToken && capabilities.value.canManage && canConvert(props.session))
const converted = computed(() => convertedLabel(props.session))
// Older 'chat' records use the streaming transport, now rendered only in Workspace.
const isChat = computed(() => props.session?.uiMode === 'chat')
// The chat, with one pane beside it, or the terminal in its place (#783, #826). SessionWorkspace owns which.
const initialView = isChat.value || (props.initialUi || preferredUi()) === 'workspace' ? 'chat' : 'terminal'
const view = ref(initialView)
const terminalShown = computed(() => view.value === 'terminal')
const terminalTab = ref(isChat.value ? 'shell' : 'agent')
// The Workspace is the one place the saved conversation is shown; a separate Transcript tab
// duplicated it and was removed (#113). Streaming sessions render their own frames instead.
const conversationVisible = computed(() => !isChat.value)
// Menu detection does not depend on the terminal pane, so answering never requires opening it.
const cliMenu = ref(null)
const managesSession = computed(() => capabilities.value.canManage && !props.sharedToken)
const saveWarning = computed(() => managesSession.value && props.session.saveWarning)
const stateWithheld = computed(() => managesSession.value && progress.withheld.has(props.session.id))
const historyGap = ref(false)
function onPersistence({ withheld, historyGap: gap }) {
  historyGap.value = managesSession.value && gap === true
  if (!managesSession.value) return
  if (withheld) progress.withheld.add(props.session.id)
  else progress.withheld.delete(props.session.id)
}
const handoverProblem = ref(null)
watch(() => props.session.id, () => { historyGap.value = false; handoverProblem.value = null; providerPending.value = false })
// #684: what used to stand as lines above the conversation — the startup failure, a secret change
// waiting for a restart, a refused git sign-in — is listed here instead, each with its action, so
// the conversation keeps that height for as long as the state lasts.
const gitSignIn = useRefusedGitProviders(() => props.session, () => managesSession.value, actionDialog)
const secretProblems = computed(() => !managesSession.value ? 0
  : (props.session.secretsWithdrawn ? 1 : 0) + (props.session.scheduleSecretsOutdated || props.session.secretsPendingRestart ? 1 : 0))
const startupFailure = computed(() => props.session.failureReason || '')
// The hub lists these to the owner only; a recipient learns nothing about the owner's project.
const runtimeMcpProblems = computed(() => managesSession.value ? props.session.runtimeMcpProblems || [] : [])
const projectMcpProblems = computed(() => managesSession.value ? props.session.projectMcpProblems || [] : [])
const settingsProblem = computed(() => managesSession.value && !couldNotLeaveOut(props.session) && ['kept', 'noAnswer'].includes(repositorySettingsState(props.session)?.kind))
const problemCount = computed(() => [startupFailure.value, settingsProblem.value, saveWarning.value, historyGap.value, stateWithheld.value, replacementPending.value, handoverProblem.value].filter(Boolean).length
  + secretProblems.value + gitSignIn.refused.value.length + projectMcpProblems.value.length + runtimeMcpProblems.value.length)
const settingsNote = ref(null)
const settingsInfo = ref(null)
const problemsMenu = ref(null)
const secretNote = ref(null)
// Viewers without manage rights get no Edit session, so this is where they see what the session holds.
const effectiveSecrets = computed(() => props.sharedToken ? [] : props.session.effectiveSecrets || [])
const promptSuggestion = ref('')
const agentActivity = ref({ state: 'unknown', source: 'hooks' })
watch(() => agentActivity.value.state, state => { if (state === 'working') promptSuggestion.value = '' })
const workspaceActivity = computed(() => {
  if (!isLive.value) return { state: 'idle' }
  // Approval only for a real permission request (#252): a hub approval record, or the runtime
  // saying its turn waits in a permission dialog. A question, a CLI menu or a waiting turn the
  // runtime did not label is an answer the person owes.
  if (pendingPermissions.value.length || (agentActivity.value.state === 'waiting' && agentActivity.value.reason === 'approval'))
    // With a request at the hub there is somebody to answer it, whatever the runtime said before.
    return { state: 'waiting', reason: 'approval', hubAway: !pendingPermissions.value.length && Boolean(agentActivity.value.hubAway) }
  // Not the session's questionPending (#343): the hub sets it for the chat relays whenever a turn
  // ends — Claude Code's idle notification a minute after every answer, the Codex, Cursor and
  // OpenCode turn hooks at once — so it said "Waiting for your answer" at nearly every idle prompt.
  // The runtime knows when a question tool opens and closes; the screen shows a CLI's own menus.
  if (agentActivity.value.state === 'waiting' || cliMenu.value) return { state: 'waiting', reason: 'answer' }
  return statuses.agent === 'connected' ? agentActivity.value : { state: 'unknown' }
})
watch(() => props.session.id, () => { promptSuggestion.value = ''; agentActivity.value = { state: 'unknown', source: 'hooks' } })
// Whether the composer's Stop has a turn to stop (#686). The runtime's own state, not
// workspaceActivity: that also says "waiting" for a CLI menu at an idle prompt, where Esc stops
// nothing. A turn waiting for an approval or an answer still runs, and Stop ends it.
// A runtime without turn hooks (source "output") only knows whether the screen changed in the
// last moments: Stop would vanish during a quiet tool run and flash on an idle redraw, so there it
// stays while the agent is connected, as before #686. Esc at an idle prompt does nothing.
const secretsAsked = ref(0)
const secretsPast = ref(0)
const secretCard = ref(null)
async function openSecretRecord() {
  sessionMenu.value?.close({ refocus: true })
  await show('chat')
  await nextTick()
  await secretCard.value?.showRecord()
}
const answerBehindPane = computed(() => view.value === 'chat' ? '' : secretsAsked.value ? 'the agent asks for a secret' : workspaceActivity.value.state !== 'waiting' ? ''
  : workspaceActivity.value.reason === 'approval' ? 'the agent waits for your approval' : 'the agent waits for your answer')
// The approval row below says it with the tool's name; the activity line would be the same sentence
// twice. It stays for a screen reader, whose live region it is, and for people without that row.
const activityRepeated = computed(() => waitsForOthers.value || pendingPermissions.value.length > 0 && workspaceActivity.value.reason === 'approval')
// Only the hub can distinguish an owner approval from other waits without exposing the tool.
// A finished turn also sets questionPending, so that flag alone cannot tell a Viewer to wait.
const watching = computed(() => !capabilities.value.canWrite)
const signalNotice = computed(() => {
  if (props.sharedToken || watching.value) return ''
  switch (props.session.signalNotice) {
    case 'failed-question': return 'Signal couldn’t deliver this question to you. Answer here.'
    case 'unknown-question': return 'Signal delivery of this question is unconfirmed. You can answer here.'
    case 'failed': return 'Signal couldn’t deliver a message to you. Check the conversation here.'
    case 'unknown': return 'Signal delivery is unconfirmed. Check the conversation here.'
    default: return ''
  }
})
const viewerApproval = computed(() => watching.value && props.session.phase === 'Running' && props.session.approvalPending === true)
const waitsForOthers = computed(() => watching.value && isLive.value
  && (workspaceActivity.value.state === 'waiting' || (workspaceActivity.value.state === 'working' && Boolean(props.session.questionPending || props.session.questionOpen))))
const turnRunning = computed(() => canCompose.value &&
  (agentActivity.value.source === 'output' || ['working', 'waiting'].includes(agentActivity.value.state)))
// The banner over the session (#343): "asking" only while a question is open. The hub's
// questionPending, set whenever a turn ends, still means "your turn" where the activity line and
// notice are not shown — the terminal tab and streaming sessions — and says so, not "asking".
const asking = computed(() => workspaceActivity.value.state === 'waiting' && workspaceActivity.value.reason === 'answer' ? 'question'
  : props.session.questionPending && isChat.value ? 'reply' : '')
// The CLI screen the notice shows, its text completed from the open question tool's own input.
const questionMenu = computed(() => withApproval(withQuestions(cliMenu.value,
  agentActivity.value.state === 'waiting' && agentActivity.value.reason === 'answer' ? agentActivity.value.questions : undefined), agentActivity.value.approval))
// The call behind a request that waits at the hub, whose own record names only the kind of tool:
// that record is what the chat relays post (#835).
const requestedCall = id => agentActivity.value.approvals?.find(entry => entry.id === id)
const agentTerminal = ref(null)
const composer = ref(null)
const timeline = ref(null)
// Compact bar (#712): find and a composer-less Workspace's model, account and auto approve go into
// ⋯. Always below 520 px; above that when the bar's row would overflow — it does not wrap there,
// and a long model name with the view switch, Read-only, the account and Files pushed ⋯ past the
// right edge at 600 px (review of #713). The width at which it overflowed is kept, so the items
// come back only once that much room exists instead of flickering in and out at the edge.
const sessionBar = ref(null)
const barCompact = ref(false)
// --- A phone's bars leave while the person reads (#783, lib/reading-bars.js) ---
const phoneQuery = window.matchMedia?.('(max-width: 760px)')
const phone = ref(Boolean(phoneQuery?.matches))
const onPhoneChange = event => { phone.value = event.matches }
phoneQuery?.addEventListener?.('change', onPhoneChange)
onBeforeUnmount(() => phoneQuery?.removeEventListener?.('change', onPhoneChange))
const readingOn = ref(false)
const bars = readingBars()
const decisionSheet = ref(false)
// Conversation mode, below; up here because the bars wait for it too.
const voice = shallowRef(null)
const talking = computed(() => !!voice.value?.state.on)
const decisionBanner = ref(null)
// On a phone the questions stand below the conversation in the page too, not only on the screen:
// moved by CSS alone, Tab went to them first and to the composer only after every message.
const sheetPlace = ref(null)
const composerBox = () => sessionBar.value?.closest('.term-wrap')?.querySelector('.message-composer')
const writingToAgent = () => phone.value && Boolean(composerBox()?.contains(document.activeElement))
// The field itself would open the keyboard again after a tap on an answer; the box around it is
// where Tab goes on to the field.
async function leaveQuestions(typing) {
  await nextTick()
  if (talking.value) { document.querySelector('[data-conversation-main]')?.focus(); return }
  const box = composerBox()
  if (!box) { focusBarStart(); return }
  if (typing) { box.querySelector('textarea')?.focus(); return }
  box.tabIndex = -1
  box.focus({ preventScroll: true })
}
function focusBarStart() { sessionBar.value?.querySelector('.tabs button')?.focus() }
async function quoteMessage(text) {
  // The sheet covers the field the quote goes into.
  if (phone.value && decisionSheet.value) await decisionBanner.value?.setAside()
  composer.value?.quote(text)
}
const barsNeeded = computed(() => !['chat', 'browser'].includes(view.value) || isStopped.value || decisionSheet.value || pendingPermissions.value.length > 0 || secretsAsked.value > 0
  || talking.value || Boolean(cliMenu.value) || workspaceActivity.value.state === 'waiting')
const barsHidden = computed(() => readingOn.value && !barsNeeded.value)
const BARS = '.phone-head, .session-bar, .message-composer'
async function onReading(event) {
  const el = event.target
  if (!phoneQuery?.matches || !el.matches?.('.conversation-scroll, .chat-scroll')) return
  const next = bars.scrolled(el)
  if (next === 'hide' && !readingOn.value && !barsNeeded.value) {
    // What holds the focus or an open menu is in use.
    const root = event.currentTarget.closest('.term-wrap')
    if ((document.activeElement?.closest?.(BARS) && !document.activeElement.matches('.message-composer')) || root.querySelector(':is(.phone-head, .session-bar, .message-composer) [aria-expanded="true"]')) return
    readingOn.value = true
  } else if (next === 'show' && barsHidden.value) {
    // The bars take their room from the bottom, so the last line would slip behind them.
    const left = el.scrollHeight - el.scrollTop - el.clientHeight
    readingOn.value = false
    if (left < 48) { await nextTick(); el.scrollTop = el.scrollHeight - el.clientHeight - left }
  } else if (next === 'show') readingOn.value = false
}
async function showBars() {
  const root = sessionBar.value?.closest('.term-wrap')
  readingOn.value = false
  bars.reset()
  await nextTick()
  ;(root?.querySelector('.message-composer textarea') || root?.querySelector('[data-phone-head] button, [data-session-bar] button'))?.focus()
}
let compactUntil = 0
let barObserver = null
function measureBar() {
  const bar = sessionBar.value
  const width = bar?.clientWidth || 0
  if (!width) return
  for (const child of bar.children) barObserver?.observe(child)
  if (width <= 520) { barCompact.value = true; compactUntil = 0; return }
  if (!barCompact.value) {
    if (bar.scrollWidth > width + 1) { compactUntil = bar.scrollWidth; barCompact.value = true }
  } else if (width >= compactUntil) {
    compactUntil = 0
    barCompact.value = false
    void nextTick(measureBar)
  }
}
onMounted(() => {
  if (typeof ResizeObserver !== 'undefined') barObserver = new ResizeObserver(() => measureBar())
  if (sessionBar.value) barObserver?.observe(sessionBar.value)
  window.addEventListener('resize', measureBar)
  void nextTick(measureBar)
})
onBeforeUnmount(() => { barObserver?.disconnect(); window.removeEventListener('resize', measureBar) })
const findShortcut = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '') ? '⌘F' : 'Ctrl+F'
const transcriptError = ref('')
const transcriptBusy = ref(false)
const canTask = computed(() => !replacementPending.value && capabilities.value.canWrite && isLive.value &&
  String(props.session?.mode).toLowerCase() === 'interactive')
const canCompose = computed(() => canTask.value && statuses.agent === 'connected')
const shellOpened = ref(false)
const shareOpen = ref(false)
// The Workspace conversation's page: null until first loaded. `source` is 'native' (role-tagged turns
// from the provider's own transcript) or 'scrollback' (cleaned terminal text, rendered through
// the heuristics in lib/transcript.js because terminal output has no roles).
const conversation = ref(null)
const transcriptItems = computed(() => toTranscriptItems(conversation.value))
// A stopped session works through nothing, whatever its list last said.
const steps = computed(() => isLive.value ? agentSteps(transcriptItems.value) : null)
// Loaded and nothing in it: the stopped notice must not point at a conversation "above" (#728 review).
const conversationEmpty = computed(() => conversationVisible.value && conversation.value !== null && !transcriptItems.value.length)
// What a live session with nothing written yet is doing, or '' once there is something to show
// or the agent is up and waiting for a task. An autonomous run stays "starting" until its first
// output: it has no idle prompt to invite a task at, so its empty conversation only means early.
// "Connected" alone is not "up": the hub accepts the terminal socket before it dials the pod, so
// while the agent's server is not listening yet the socket opens, closes and reopens every two
// seconds. The agent answers the activity subscription at once, and every close resets the state
// to 'unknown'. Its `ready` says the CLI runs and takes input; a hook-driven state stays
// 'unknown' until the CLI's first hook, which an idle Claude never fires before someone types
// (#306). A runtime without `ready` is up once its state is known.
const conversationStarting = computed(() => {
  if (!isLive.value || transcriptItems.value.length) return ''
  if (props.session?.phase === 'Pending') return 'Waiting for the session’s pod to start…'
  const agentUp = agentActivity.value.ready ?? agentActivity.value.state !== 'unknown'
  if (statuses.agent !== 'connected' || !agentUp) return 'Starting the agent…'
  return String(props.session?.mode).toLowerCase() === 'interactive' ? '' : 'The agent is starting its task…'
})
// Composer messages that reached the terminal and that the CLI has not taken yet (#153), kept
// per session like drafts so switching sessions does not forget them.
const sentMessages = ref(workspaceSent.get(props.session?.id) || [])
let sentCounter = 0
function loadSent(id) { sentMessages.value = workspaceSent.get(id) || [] }
function saveSent() {
  if (sentMessages.value.length) workspaceSent.set(props.session.id, sentMessages.value)
  else workspaceSent.delete(props.session.id)
}
function onComposerSent(text, { fileIds = [] } = {}) {
  if (!trackable(text, conversation.value?.source)) return
  sentMessages.value = [...sentMessages.value, { ...sentEntry(`sent-${Date.now()}-${++sentCounter}`, text, transcriptItems.value, fileIds), at: new Date().toISOString() }]
  saveSent()
}
watch(transcriptItems, items => {
  if (!sentMessages.value.length) return
  const left = stillPending(sentMessages.value, items)
  if (left.length !== sentMessages.value.length) { sentMessages.value = left; saveSent() }
})
const showMessages = managesSession
const { queue, open: queueOpen, count: queueCount, closeQueue, offset: queueOffset, total: hubTotal, pageSize, pendingItems, visibleMessages, refreshMessages, sendPendingNow,
  dismissPending, dismissMessage, error: queueError, loaded: queueLoaded } = useMessageQueue({
  session: () => props.session, manages: showMessages, sent: sentMessages, saveSent, canCompose, composer,
  interrupt: () => agentTerminal.value.interruptQueue()
})
function openQueue() {
  sessionMenu.value.close({ refocus: true })
  queueOpen.value = true
  refreshMessages()
  refreshTranscript()
}
const workspace = ref(null)
const sessionMenu = ref(null)
const actionsOpen = ref(false)
const providerSwitch = ref(null)
const statuses = reactive({ agent: 'connecting…', shell: '' })
// The connection is a dot with its words in the tooltip and the accessible name (#551): as a
// word it took a slot in the bar that the controls next to it needed.
const shellActive = computed(() => terminalShown.value && terminalTab.value === 'shell')
const connectionText = computed(() => (shellActive.value ? statuses.shell : statuses.agent) || '')
const connectionTone = computed(() => connectionText.value === 'connected' ? 'ok'
  : /^connecting|^reconnecting/.test(connectionText.value) ? 'pending'
  : ['', 'history'].includes(connectionText.value) ? 'none'
  // Before the pod runs, every attempt is refused. That is no loss.
  : props.session?.phase === 'Pending' ? 'pending' : 'down')
// Words, not a colour (WCAG 1.4.1, council S3): a healthy connection shows nothing at all, and only
// a lost or pending one takes space in the bar, as an icon on a phone and with its word elsewhere.
const connectionWord = computed(() => connectionTone.value === 'pending' ? (/^reconnecting/.test(connectionText.value) ? 'Reconnecting…' : 'Connecting…')
  : connectionTone.value === 'down' ? 'Disconnected' : '')
const connectionLabel = computed(() => `${shellActive.value ? 'Shell' : 'Agent'}: ${connectionText.value || 'not connected'}`)
// What the closed "⋯" menu must still signal, else open messages or an outdated image go unseen.
const menuAttention = computed(() => [
  showMessages.value && visibleMessages.value.length ? `${visibleMessages.value.length} open message${visibleMessages.value.length === 1 ? '' : 's'}` : '',
  props.session?.outdatedImage ? 'outdated image' : ''
].filter(Boolean).join(', '))

// In-app approval of tool-permission requests (in addition to the messengers).
const pendingPermissions = ref([])
let permissionTimer
let conversationTimer
const CONVERSATION_POLL_MS = 1000

async function refreshPermissions() {
  if (props.sharedToken || !capabilities.value.canManage || !isLive.value) {
    pendingPermissions.value = []
    return
  }
  try { pendingPermissions.value = await api.listPermissions(props.session.id) } catch {}
}

// Fleet inbox: messages other agents of the project sent to this session. The view is
// read-only — only the agent's own inbox poll marks messages delivered — so a banner
// stays visible until the agent picks the message up or the user dismisses it. A priority
// message was pushed into the agent the moment it arrived, so it is shown for a while after
// delivery too: the person would otherwise never see what interrupted their agent.
const expandedMessages = ref(new Set())
const isExpanded = id => expandedMessages.value.has(id)
function toggleExpanded(id) {
  const next = new Set(expandedMessages.value)
  if (next.has(id)) next.delete(id); else next.add(id)
  expandedMessages.value = next
}
// Tiles show three lines; a longer body gets a "Show more". Line count is the honest signal,
// the length a fallback for one long paragraph that wraps past three lines anyway.
const CLAMP_LINES = 3
const CLAMP_CHARS = 240
const needsClamp = m => m.body.split('\n').length > CLAMP_LINES || m.body.length > CLAMP_CHARS
function messageTime(m) {
  return shortMessageTime(m.createdAt)
}

// "Message this agent": the owner pushes a message into their own session. This is the only
// way to reach a chat-mode or autonomous session from the app without a terminal to type in,
// and it is what a fleet peer does with agent_send — same endpoint family, same flags.
const sendOpen = ref(false)
const sendText = ref('')
const sendPriority = ref(true)
const sendInterrupt = ref(false)
const sendBusy = ref(false)
const sendNote = ref('')
const showSendMessage = computed(() => showMessages.value && isLive.value)
const unattended = computed(() => isUnattended(props.session))
const canStopRun = computed(() => unattended.value && !isChat.value && props.session.phase === 'Running' && !props.session.stoppedBy &&
  !props.session.waitingForFiles && !props.sharedToken && capabilities.value.canWrite)
const canPush = computed(() => canPushMessage(props.session))
watch(sendInterrupt, stop => { if (stop) sendPriority.value = true })
watch(sendPriority, urgent => { if (!urgent) sendInterrupt.value = false })

async function sendMessage() {
  const body = sendText.value.trim()
  if (!body || sendBusy.value) return
  sendBusy.value = true
  sendNote.value = ''
  try {
    const priority = canPush.value && sendPriority.value
    const interrupt = canPush.value && sendInterrupt.value
    const result = await api.sendSessionMessage(props.session.id, { body, priority, interrupt })
    sendText.value = ''
    switch (result?.deliveredVia) {
      case 'mod':
        if (interrupt) sendNote.value = 'Interruption requested. The session has the message.'
        else if (priority) sendNote.value = 'Sent to the session. The agent may finish a running tool first.'
        else sendNote.value = 'Queued. The message can wait until the current turn ends. For urgent messages, choose priority.'
        break
      case 'injected':
        sendNote.value = 'Sent to the running session.'
        break
      case 'next_turn':
        sendNote.value = 'Waiting for the next turn or an inbox check.'
        break
      default:
        sendNote.value = result?.note || (canPush.value ? 'Waiting. The agent reads it when it next checks its messages.' : 'Sent.')
    }
    await refreshMessages()
  } catch (e) {
    sendNote.value = e?.message || 'The message could not be sent.'
  } finally {
    sendBusy.value = false
  }
}

// What was decided here stays as one line in the conversation (#579) instead of vanishing with the
// prompt: the person can still see what they let through. Only this view knows it; the hub keeps
// no record of who answered, so a reload or another browser does not show these lines.
const decidedPermissions = ref([])
const DECIDED_KEPT = 20
const DECISION_WORDS = { allow: 'Allowed', allowAlways: 'Always allowed', deny: 'Denied' }
function noteDecision(key, decision, text) {
  decidedPermissions.value = [...decidedPermissions.value, { key, decision, text, at: new Date().toISOString() }].slice(-DECIDED_KEPT)
}
async function decidePermission(reqId, decision) {
  const request = pendingPermissions.value.find(p => p.id === reqId)
  pendingPermissions.value = pendingPermissions.value.filter(p => p.id !== reqId)
  try {
    // The stored decision, not the pressed button: the session's sharing policy can turn an allow
    // into a deny.
    const stored = (await api.decidePermission(props.session.id, reqId, decision))?.decision || decision
    if (request) noteDecision(reqId, stored, `${DECISION_WORDS[stored] || stored} · ${permissionTitle(request.tool)}${request.summary ? ` — ${request.summary}` : ''}`)
  } catch {}
}
// A long summary (a whole shell command) is cut to one line; the person opens it to read it all
// before deciding.
const expandedPermissions = ref(new Set())
function togglePermissionDetails(id) {
  const next = new Set(expandedPermissions.value)
  if (next.has(id)) next.delete(id); else next.add(id)
  expandedPermissions.value = next
}

// Auto approve takes effect on the running session: the backend reads the flag per
// permission request. Kept as local state so the toggle reacts immediately; the session
// list picks the new value up on its next refresh.
const autoApprove = ref(!!props.session?.autoApprove)
const autoApproveBusy = ref(false)
watch(() => props.session?.autoApprove, v => { autoApprove.value = !!v })

const autoApproveHint = computed(() => `${AUTO_APPROVE_QUESTION} ${autoApproveWarning(!!props.session?.runAsRoot)}`)
// "Allow everything" on an approval asks first, as the composer's toggle does: it turns on the
// same flag, and a button that skipped the root warning would make the warning on the other path
// pointless.
const confirmingAllowAll = ref(false)
function confirmAllowAll() { confirmingAllowAll.value = false; void toggleAutoApprove(true) }

async function toggleAutoApprove(wanted) {
  const next = typeof wanted === 'boolean' ? wanted : !autoApprove.value
  if (next === autoApprove.value) return
  const open = pendingPermissions.value.length
  autoApprove.value = next
  autoApproveBusy.value = true
  try {
    await api.updateSession(props.session.id, { autoApprove: next })
    noteDecision(`auto-${Date.now()}`, next ? 'auto-on' : 'auto-off', next
      ? `Auto approve turned on${open ? ` · ${open} open request${open === 1 ? '' : 's'} allowed` : ''}`
      : 'Auto approve turned off')
    // Enabling it clears the prompts the backend just resolved.
    await refreshPermissions()
  } catch (e) {
    autoApprove.value = !next
  } finally {
    autoApproveBusy.value = false
  }
}

// Provider account of a running Subscription session. The owner can move it to another of
// their stored logins; the pod swaps the file and restarts the agent with resume, so the
// conversation continues under the other account (docs/provider-accounts.md).
const providerAccounts = ref({})
const accountList = computed(() => accountsFor(providerAccounts.value, props.session?.agent))
// What the session is known to run on right now. The parent's session object only picks the
// new id up on its next refresh, so a switch made here is remembered until then.
const switchedTo = ref('')
// The pin, else what the last start mounted (the hub records it), else the default.
const currentAccountId = computed(() =>
  switchedTo.value || props.session?.credentialId || props.session?.resolvedCredentialId || defaultAccountId(accountList.value))
const currentAccount = computed(() => accountList.value.find(a => a.id === currentAccountId.value) || null)
// The hub moved the session on its own (docs/account-limits.md): the record's account changed
// under a running session without this view asking for it. Shown until dismissed; a switch
// made from the dropdown here is reported through accountNote instead.
const autoSwitched = ref(null)
watch(() => props.session?.credentialId, (id, previous) => {
  if (!id || !previous || id === previous || id === switchedTo.value || !isLive.value) return
  autoSwitched.value = id
})
const autoSwitchedLabel = computed(() => {
  const account = accountList.value.find(a => a.id === autoSwitched.value)
  return account ? accountOptionLabel(account) : autoSwitched.value
})
// The account the session runs on is at its usage limit. Whether another one could take
// over is what the person wants to know — the hub has already tried (or was told not to).
const accountAtLimit = computed(() => !props.sharedToken && capabilities.value.canManage && isLive.value
  && props.session?.authMode === 'Subscription' && isAccountExhausted(currentAccount.value))
// What the session agent reports about its own start (docs/claude-setup-token.md).
const openSettings = inject('openSettings', null)
const hasRuntimeNotice = name => !props.sharedToken && capabilities.value.canManage && isLive.value && !!props.session?.runtimeNotices?.includes(name)
const tokenRefused = computed(() => hasRuntimeNotice('setup-token-refused'))
// Said once per session in this browser: nothing is broken, so a reload must not bring it back.
const extensionKey = id => `agenthub:extension-note:${id}`
const extensionSeen = id => { try { return localStorage.getItem(extensionKey(id)) === '1' } catch { return false } }
const extensionDismissed = ref('')
const extensionMissing = computed(() => hasRuntimeNotice('extension-missing') && extensionDismissed.value !== props.session.id && !extensionSeen(props.session.id))
function dismissExtension() {
  extensionDismissed.value = props.session.id
  try { localStorage.setItem(extensionKey(props.session.id), '1') } catch { /* private mode: until the next reload */ }
}
const hasAlternative = computed(() => availableAlternatives(accountList.value, currentAccountId.value).length > 0)
const pendingAccountId = ref('')
const pendingAccount = computed(() =>
  accountList.value.find(a => a.id === pendingAccountId.value && a.id !== currentAccountId.value) || null)
const accountBusy = ref(false)
const accountNote = ref('')
// What the Workspace already knows would make the session agent refuse a live model switch (#478).
// Where the model picker and the auto approve state sit (#579): in the composer's bar when there
// is a composer, else in the session bar (a viewer, a stopped or autonomous session; on a phone in
// ⋯), or in the strip of a streaming session without one. Where the terminal fills a phone's screen,
// its key row shows auto approve: a flag that lets tools run unattended must stay in sight.
const composerShown = computed(() => !isChat.value && !isStopped.value && capabilities.value.canWrite
  && String(props.session.mode).toLowerCase() === 'interactive')
// The chat stream shows its composer exactly then (WorkspaceStream's canSend).
const chatComposer = computed(() => isChat.value && ['Running', 'Pending'].includes(props.session?.phase) && !!capabilities.value.canWrite)
const controlsAt = computed(() => isChat.value ? 'drawer' : composerShown.value ? 'composer' : 'toolbar')
const showModelSwitch = computed(() => !props.sharedToken && !replacementPending.value)
const canToggleAutoApprove = computed(() => capabilities.value.canManage && !props.sharedToken && isLive.value)
const showAutoApprove = computed(() => !props.sharedToken && isLive.value && (canToggleAutoApprove.value || autoApprove.value))
const modelSwitchBusy = computed(() => busyReason(workspaceActivity.value,
  { pendingPermissions: pendingPermissions.value.length, menuOpen: !!cliMenu.value }))
// Shared sessions must never resolve an owner's account against the recipient's logins.
const accountProps = computed(() => ({
  type: props.session.authMode === 'CustomEndpoint' ? 'Custom endpoint' : authLabel(props.session.authMode),
  account: capabilities.value.canManage && props.session.authMode === 'Subscription' ? currentAccount.value : null,
  accounts: showAccountSwitch.value ? accountList.value : [],
  switchable: showAccountSwitch.value,
  busy: accountBusy.value
}))
const currentAccountIdentity = computed(() => [currentAccount.value?.email, currentAccount.value?.organization].filter(Boolean).join(' · '))
const showAccountSwitch = computed(() => !props.sharedToken && capabilities.value.canManage
  && props.session?.phase === 'Running' && props.session?.authMode === 'Subscription' && accountList.value.length >= 2)

async function loadAccounts() {
  if (props.sharedToken || !capabilities.value.canManage) return
  try { providerAccounts.value = (await api.listProviderAccounts()) || {} } catch { providerAccounts.value = {} }
}

function chooseAccount(event) {
  pendingAccountId.value = event.target.value
  accountNote.value = ''
}

async function confirmAccountSwitch() {
  const target = pendingAccount.value
  if (!target || accountBusy.value) return
  if (!await progress.confirm(props.session.id, 'Switch account')) return
  accountBusy.value = true
  try {
    await api.switchSessionCredential(props.session.id, target.id)
    switchedTo.value = target.id
    pendingAccountId.value = ''
    accountNote.value = `Switched to “${target.label}” — the agent restarts and resumes the conversation.`
  } catch (e) {
    // The choice is dropped with the failure: the dropdown falls back to the account the session
    // still runs on, and the reason is shown where the confirmation was instead of under it.
    pendingAccountId.value = ''
    accountNote.value = e?.message || 'The account could not be switched.'
  } finally {
    accountBusy.value = false
  }
}

onMounted(() => {
  if (conversationVisible.value) void loadTranscript()
  refreshPermissions()
  refreshMessages()
  loadAccounts()
  permissionTimer = setInterval(() => { refreshPermissions(); refreshMessages() }, 4000)
  conversationTimer = setInterval(() => refreshTranscript(), CONVERSATION_POLL_MS)
})
onBeforeUnmount(() => { clearInterval(permissionTimer); clearInterval(conversationTimer) })
watch(() => props.session?.id, () => {
  pendingPermissions.value = []
  loadSent(props.session?.id)
  conversation.value = null
  transcriptError.value = ''
  cliMenu.value = null
  shellOpened.value = false
  terminalTab.value = isChat.value ? 'shell' : 'agent'
  statuses.agent = 'connecting…'
  switchedTo.value = ''
  pendingAccountId.value = ''
  accountNote.value = ''
  autoSwitched.value = null
  decidedPermissions.value = []
  expandedPermissions.value = new Set()
  confirmingAllowAll.value = false
  refreshPermissions()
  refreshMessages()
  loadAccounts()
  if (conversationVisible.value) loadTranscript()
})
// The session agent uploads once more as it exits; one final fetch after the phase settles
// picks that tail up instead of leaving the conversation on the last live poll.
watch(isLive, (live, wasLive) => { if (!live && wasLive) refreshTranscript(true) })
watch(() => props.session?.credentialId, id => { if (id && id === switchedTo.value) switchedTo.value = '' })

const repoLabel = computed(() => repoShortName(sessionRepoUrl(props.session)))

async function fetchConversation(offset, max) {
  const args = max === undefined ? [offset] : [offset, max]
  return props.sharedToken
    ? getSharedConversation(props.sharedToken, ...args)
    : api.getConversation(props.session.id, ...args)
}

async function loadTranscript() {
  const sessionId = props.session?.id
  const token = props.sharedToken
  transcriptBusy.value = true
  transcriptError.value = ''
  try {
    const page = await fetchConversation(-1)
    if (sessionId !== props.session?.id || token !== props.sharedToken) return
    conversation.value = conversationState(page)
  } catch {
    if (sessionId !== props.session?.id) return
    transcriptError.value = 'Could not load the conversation.'
  } finally {
    if (sessionId === props.session?.id && token === props.sharedToken) transcriptBusy.value = false
  }
}

async function loadEarlier() {
  const current = conversation.value
  if (!current || current.offset <= 0 || transcriptBusy.value) return
  transcriptBusy.value = true
  transcriptError.value = ''
  try {
    const size = current.source === 'native' ? 500 : 100_000
    const start = Math.max(0, current.offset - size)
    const page = await fetchConversation(start, current.offset - start)
    if (conversation.value !== current) return
    if (page.source !== current.source || page.conversationId !== current.conversationId || page.nextOffset !== current.offset) {
      transcriptBusy.value = false
      return await loadTranscript()
    }
    conversation.value = { ...current, offset: page.offset,
      entries: (page.entries || []).concat(current.entries), text: (page.text || '') + current.text }
  } catch {
    transcriptError.value = 'Could not load earlier messages.'
  } finally {
    transcriptBusy.value = false
  }
}

// Follows a running session from the cursor the last page left, so the Workspace shows what the
// agent is doing now rather than what it had done when it was opened. The hub reads a running
// session's transcript from its pod by byte offset (#111), so a poll costs one small page, and
// once a second keeps the view within the one to two seconds of the terminal the issue asks for.
// A hidden browser tab skips its polls; the next visible one catches up from the same cursor.
async function refreshTranscript(force = false) {
  const current = conversation.value
  if (transcriptBusy.value || !conversationVisible.value || (!isLive.value && !force)) return
  if (!force && typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  if (!current) return loadTranscript()
  const sessionId = props.session?.id
  try {
    const page = await fetchConversation(current.nextOffset)
    if (sessionId !== props.session?.id || conversation.value !== current) return
    const merged = mergeConversationPage(current, page)
    if (merged) conversation.value = merged
    else await loadTranscript()
  } catch {}
}

// With the keyboard the focus goes along: the panes come before the bar in the page, so Tab from the
// button that opened one led past it. Escape or Chat then returns to that button.
let opener = null
async function pressPane(name, event) {
  // The button of the open pane closes it (#826): on a phone the pane covers the chat, and people tap
  // the same button to get back. The ⋯ menu's entries only ever open.
  if (name !== 'chat' && view.value === name && event.currentTarget.dataset.view) return show('chat')
  const byKeyboard = event.detail === 0 && name !== 'chat'
  if (byKeyboard) opener = event.currentTarget.closest('[data-session-menu-panel]') ? '[data-session-menu-toggle]' : `[data-view="${name}"]`
  await show(name)
  if (!byKeyboard) return
  await nextTick()
  document.querySelector('[data-session-pane]')?.focus({ preventScroll: true })
}
// 'agent' and 'shell' are the terminal pane's tabs; everything else is a pane, or the chat.
async function show(name) {
  if (name === 'agent' || name === 'shell') { terminalTab.value = name; name = 'terminal' }
  if (name === 'terminal' && terminalTab.value === 'shell') shellOpened.value = true
  await workspace.value?.show(name)
}
// A touch device can have a keyboard too, and nothing says so before it is used. These keys do: an on-screen
// keyboard has none of them. A touch afterwards means the person is back to that.
const hardKeys = ref(false)
const HARD_KEY = /^(Tab|Escape|Arrow\w+|Page\w+|Home|End|F\d+)$/
const onHardKey = event => { if (event.type === 'pointerdown') hardKeys.value = false; else if (HARD_KEY.test(event.key)) hardKeys.value = true }
onMounted(() => { for (const type of ['keydown', 'pointerdown']) document.addEventListener(type, onHardKey, true) })
onBeforeUnmount(() => { for (const type of ['keydown', 'pointerdown']) document.removeEventListener(type, onHardKey, true) })
// To the button of the open terminal, which stays open: Enter there, or on Chat, goes back to the chat.
function leaveTerminal() { sessionBar.value?.querySelector('.tabs [data-view="terminal"]')?.focus() }
function onViewChange(name) {
  // Closed from inside with Escape, the pane takes the focus with it; the bar is where to go on.
  if (name === 'chat' && document.activeElement?.closest?.('[data-session-pane]')) {
    const back = opener || `[data-view="${view.value}"]`
    void nextTick(() => ([...sessionBar.value?.querySelectorAll(back) || []].pop() || sessionBar.value?.querySelector('[data-view="chat"]'))?.focus())
  }
  if (name === 'chat') opener = null
  // The terminal, and any pane on a narrow screen, takes the chat's place: a button in the chat that led
  // here goes away under the focus. Asked for before the page changes, looked at after.
  else if (document.activeElement?.closest?.('.chat-side')) {
    const from = document.activeElement
    void nextTick(() => { if (!from.getClientRects().length) document.querySelector('[data-session-pane]')?.focus({ preventScroll: true }) })
  }
  view.value = name
  if (name === 'terminal' && terminalTab.value === 'shell') shellOpened.value = true
}
// Find is in the chat. Where a pane covers it, the field opened unseen and the click seemed dead.
async function find({ toggle = false } = {}) {
  if (timeline.value?.onScreen?.() !== false) return toggle ? timeline.value?.toggleFind() : timeline.value?.openFind()
  await show('chat')
  await nextTick()
  await timeline.value?.openFind()
}
// The shell goes when the session ends or the role changes. Its tab went too, and the pane was empty
// over a chat it covered.
watch(() => isLive.value && capabilities.value.canShell, allowed => {
  if (allowed || terminalTab.value !== 'shell') return
  shellOpened.value = false
  if (!isChat.value) terminalTab.value = 'agent'
  else if (terminalShown.value) void show('chat')
})
// What the bar offers. Changes needs a repository; without one it is in ⋯, because an agent can
// clone one by itself.
// Down here because it reads all of what the bars wait for at once.
// Also while something is needed: scrolling behind an open question must not hide the composer that
// comes back once the question is set aside.
watch([() => props.session.id, view, barsNeeded], () => { readingOn.value = false; bars.reset() }, { flush: 'sync' })
const hasRepo = computed(() => !!repoLabel.value)
const panes = computed(() => [
  { name: 'chat', label: 'Chat' },
  ...(browserRunning.value ? [{ name: 'browser', label: 'Browser' }] : []),
  { name: 'files', label: 'Files' },
  ...(hasRepo.value ? [{ name: 'changes', label: 'Changes' }] : []),
  ...(!isChat.value || (isLive.value && capabilities.value.canShell) ? [{ name: 'terminal', label: 'Terminal' }] : [])
])
// Dragging the Browser button out of the window pops the browser out where it was dropped.
function endPaneDrag(event, name) {
  if (name !== 'browser' || (!event.screenX && !event.screenY)) return
  if (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight)
    workspace.value?.popOutBrowser({ screenX: event.screenX, screenY: event.screenY })
}

// The session keeps its id, so this view is not remounted and initialUi is not read again:
// the surface the person picked on the card is selected here.
function onConverted(id, surface) {
  void show(surface === 'terminal' ? 'agent' : 'chat')
  emit('converted', id, surface)
}

function onCliMenu(menu) {
  cliMenu.value = menu
  // The composer's "answer the menu first" is about this menu; it goes when the menu does.
  if (!menu) composer.value?.clearError?.()
}
function answerCliMenu(number) {
  if (cliMenu.value) void agentTerminal.value?.sendKeys(keysForOption(cliMenu.value, number)).catch(() => {})
}
async function sendSignInCode(value) {
  if (cliMenu.value?.kind !== 'signin' || !capabilities.value.canWrite || !isLive.value) throw new Error('Sign-in unavailable')
  await agentTerminal.value.sendKeys(['\x1b[200~' + value + '\x1b[201~', '\r'])
}
function retrySignIn() {
  void agentTerminal.value?.sendKeys(['\r']).catch(() => {})
}
function answerCliMenuText(number, text) {
  if (cliMenu.value) void agentTerminal.value?.sendKeys(keysForAnswer(cliMenu.value, number, text)).catch(() => {})
}
function stepCliMenu() {
  if (cliMenu.value?.step) void agentTerminal.value?.sendKeys(keysForStep(cliMenu.value)).catch(() => {})
}
function backToAnswers() {
  void agentTerminal.value?.sendKeys([END_KEYS]).catch(() => {})
}
function pageDialog(direction) {
  void agentTerminal.value?.sendKeys([PAGE_KEYS[direction]]).catch(() => {})
}
function confirmCliMenu() {
  void agentTerminal.value?.sendKeys([CONFIRM_KEYS]).catch(() => {})
}
function cancelCliMenu() {
  // A sign-in prompt outside the TUI (claude/sign-in.sh) does not read Esc; Ctrl+C ends it.
  const keys = cliMenu.value?.cancel === 'interrupt' ? '\x03' : CANCEL_KEYS
  void agentTerminal.value?.sendKeys([keys]).catch(() => {})
}
// Conversation mode (#833, docs/conversation-mode.md). It lives here and not in a composer: a question
// sheet takes the composer's place, and the mode has to go on under it.
const voiceMode = computed(() => (!props.sharedToken && speechSources.value[0]) || 'off')
const stream = ref(null)
const streamed = ref([])
const talksTo = () => isChat.value ? stream.value : composer.value
// What the composers show: 'on', null where the mode is not offered, else the reason it cannot start.
const voiceOffer = computed(() => {
  if (!['hub', 'browser'].includes(voiceMode.value)) return null
  if (talking.value) return 'on'
  // Cursor and OpenClaw report no turns and keep no conversation the hub reads; what the screen shows
  // has no beginning or end of an answer.
  if (!isChat.value && (!['Claude', 'Codex', 'OpenCode'].includes(props.session.agent) || conversation.value?.source === 'scrollback'))
    return { reason: `It needs the agent’s answers as text, and ${props.session.agent || 'this agent'} offers only its terminal here.` }
  return { reason: inputUnavailable(voiceMode.value) }
})
const voiceEntries = computed(() => isChat.value ? streamed.value
  : conversation.value?.source === 'native' ? transcriptItems.value.map((item, i) => ({ ...item, index: conversation.value.offset + i })) : [])
const voiceAttention = computed(() => {
  if (secretsAsked.value) return { kind: 'secret', key: 'secret' }
  if (pendingPermissions.value.length) return { kind: 'approval', key: 'permission:' + pendingPermissions.value[0].id }
  if (decisionSheet.value) return { kind: 'question', key: 'decision' }
  // Only what can be answered on the screen. The runtime says "waiting" a moment before the approval's
  // row or the CLI's menu is there, and one question was announced twice.
  const menu = questionMenu.value
  return menu ? { kind: menu.approval || agentActivity.value.reason === 'approval' ? 'approval' : 'question', key: 'menu:' + (menu.question || menu.title || '') } : null
})
// Behind another pane, and Stop with it.
const voiceCovered = ref(false)
const voiceGone = computed(() => isChat.value ? !chatComposer.value : !canTask.value)
function voiceSees() {
  const entries = voiceEntries.value
  return {
    turn: statuses.agent === 'connected' ? agentActivity.value.state : 'unknown', attention: voiceAttention.value, covered: voiceCovered.value,
    answer: finalAnswer(entries), asked: lastAsked(entries), last: entries.at(-1)?.index ?? -1, queued: !!talksTo()?.waiting,
    log: isChat.value ? null : conversation.value?.conversationId || null, loaded: isChat.value || conversation.value?.source === 'native'
  }
}
// Sync for what closes the microphone: a render later is a render too late.
watch([voiceAttention, voiceCovered, voiceGone], () => { if (talking.value) voice.value.update(voiceSees()) }, { flush: 'sync' })
watch([talking, voiceEntries, () => agentActivity.value.state, () => statuses.agent, () => talksTo()?.waiting], () => { if (talking.value) voice.value.update(voiceSees()) }, { flush: 'post' })
function startVoice(refused) {
  // Bound to this session: a late answer of the microphone must reach neither another session's agent nor its field.
  const id = props.session.id, drafts = isChat.value ? chatDrafts : workspaceDrafts
  const here = () => props.session.id === id && !voiceGone.value
  const toDraft = words => addToDraft(drafts, id, words)
  voice.value ||= createConversation({
    sources: speechSources.value.slice(), onSwitch: giveUp, allowed: here, toDraft,
    send: words => here() && talksTo() ? talksTo().sendWords(words) : (toDraft(words), false),
    stopAgent: () => Promise.resolve().then(() => isChat.value ? stream.value.interrupt() : interruptWorkspaceAgent()).catch(() => { if (voice.value) voice.value.state.note = 'Could not stop the agent. Open the terminal to check the connection.' })
  })
  if (typeof refused === 'string') { voice.value.state.note = refused; return }
  if (isChat.value) streamed.value = stream.value?.entries() || []
  voiceCovered.value = false
  voice.value.start(voiceSees())
}
function endVoice() { voice.value?.dispose(); voice.value = null; streamed.value = [] }
watch(() => props.session.id, endVoice, { flush: 'sync' })
// The mode itself moves on to the next source; a mode at rest starts anew with what is left.
watch(voiceMode, () => { if (!talking.value) endVoice() })
const onVoiceShown = () => voice.value?.shown()
document.addEventListener('visibilitychange', onVoiceShown)
onBeforeUnmount(() => { document.removeEventListener('visibilitychange', onVoiceShown); endVoice() })
watch(() => view.value, async () => {
  if (!talking.value) return
  await nextTick()
  voiceCovered.value = !document.querySelector('[data-conversation-stop]')?.getClientRects().length
})
// The question itself, never one of its buttons: the next Enter would answer it.
function showAttention() {
  const card = document.querySelector('[data-secret-request-heading]') || document.querySelector('[data-decision-heading]')
    || document.querySelector('[data-approval]') || document.querySelector('[data-cli-menu]')
  if (!card) return
  card.tabIndex = -1
  card.focus()
}
function leaveVoice() {
  void nextTick(() => (document.querySelector('[data-conversation-start]') || document.querySelector('.message-composer textarea'))?.focus())
}

function sendWorkspaceMessage(text, options) {
  if (!canCompose.value || !agentTerminal.value) {
    throw Object.assign(new Error('Agent is disconnected. Your draft is still here.'), { retryable: true })
  }
  // A message pasted into one of the CLI's own screens is not a message: its Enter picks the
  // highlighted option, or submits the text as a login code. Refused, so the draft stays.
  if (questionMenu.value) {
    throw new Error(questionMenu.value.kind === 'signin'
      ? 'Finish signing in above or in the terminal first; your draft is still here.'
      : questionMenu.value.kind === 'choice'
      ? 'The agent is showing a menu. Answer it above or in the terminal first; your draft is still here.'
      : questionMenu.value.kind === 'question'
      ? 'The agent is asking a question. Answer it in the terminal first; your draft is still here.'
      : 'The agent is waiting for input in its terminal. Answer it there first; your draft is still here.')
  }
  return agentTerminal.value.submitMessage(text, options)
}
function attachWorkspaceFiles(fileIds) {
  return terminalAttachmentPaths(api, props.session.id, fileIds)
}
// Commands that open one of the CLI's menus need nothing here: the composer sends them like any
// message, and the menu is picked up from the screen like one the person opened in the terminal.
function loadAgentCommands() {
  return api.sessionCommands(props.session.id)
}
// The driver's interruption key, as "Interrupt and send" uses: Codex then submits what it queued
// during the stuck turn at once, and the fleet messages follow at the turn's end (#562).
function interruptStalledTurn() {
  try { agentTerminal.value?.interruptQueue() } catch {}
}
// The Share and Continue-locally panels open upwards from the bar (#648) as dialogs: focus moves
// into them, stays there (focus-trap.js), and returns to what opened them when they close — the
// bar's own button, or the "⋯" menu's where the bar is too narrow to show it.
const sharePop = ref(null)
const localPop = ref(null)
const visible = el => !!el && el.offsetParent !== null
async function focusInto(pop) { await nextTick(); focusableIn(pop.value)[0]?.focus() }
watch(shareOpen, open => { if (open) void focusInto(sharePop) })
watch(localOpen, open => { if (open) void focusInto(localPop) })
function closePopover(which) {
  if (which === 'share') shareOpen.value = false
  else localOpen.value = false
  const bar = document.querySelector('[data-session-bar]')
  const own = which === 'share' ? bar?.querySelector('[data-share-toggle]') : null
  ;(visible(own) ? own : bar?.querySelector('[data-session-menu-toggle]'))?.focus()
}
// A file picked here takes the path a pasted image takes (#649): uploaded, materialized in the pod,
// and its path pasted into the CLI's input without Enter, so the person adds their words to it.
const attachInput = ref(null)
const shellTerminal = ref(null)
// A phone keyboard has no Esc, Tab, Ctrl or arrow keys, and the terminal has no input line of its
// own any more (#649), so without this row a person on a phone could not leave a CLI menu, complete
// a path, interrupt a command or walk the history (council S11). Sent as the bytes a keyboard sends.
const TERMINAL_KEYS = [
  { label: 'Esc', name: 'Escape', bytes: '\x1b' },
  { label: 'Tab', name: 'Tab', bytes: '\t' },
  { label: 'Ctrl-C', name: 'Control C, interrupt', bytes: '\x03' },
  { label: '↑', name: 'Arrow up', bytes: '\x1b[A' },
  { label: '↓', name: 'Arrow down', bytes: '\x1b[B' }
]
const keyTarget = computed(() => !terminalShown.value ? null : terminalTab.value === 'shell' ? shellTerminal.value : agentTerminal.value)
const terminalKeys = computed(() => isLive.value && !props.sharedToken && (
  terminalShown.value && (terminalTab.value === 'shell' ? capabilities.value.canShell : !isChat.value && capabilities.value.canWrite)))
function sendTerminalKey(key) { void keyTarget.value?.sendKeys([key.bytes]).catch(error => notify({ text: error?.message || 'The terminal is not connected.', key: 'terminal-key' })) }
const terminalAttach = computed(() => terminalTab.value === 'agent' && !isChat.value && !props.sharedToken && capabilities.value.canWrite && isLive.value)
function attachToTerminal(fileList) {
  const files = [...(fileList || [])]
  if (files.length) void agentTerminal.value?.attachFiles(files)
}
function stopFromBrowser() {
  Promise.resolve().then(interruptWorkspaceAgent).catch(() => notify({ text: 'Could not stop the agent. Open the terminal to check the connection.', key: 'browser-stop' }))
}
function interruptWorkspaceAgent() {
  if (!canCompose.value || !agentTerminal.value) throw new Error('Agent is disconnected')
  return agentTerminal.value.interruptAgent()
}
</script>
<template>
  <div class="term-wrap" :class="{ 'bars-hidden': barsHidden, 'sheet-open': decisionSheet }" :data-shown-view="view">
    <ActionDialog ref="actionDialog" />
    <!-- A phone's own row for the session's name (#783). In the bar below it shared one row with five
         views, ⚠ and ⋯, and with all of them it was down to one letter. -->
    <header class="phone-head" data-phone-head>
      <button v-if="!sharedToken" type="button" class="nav-toggle" data-navigation-toggle aria-controls="app-sidebar"
        :aria-expanded="navigationOpen ? 'true' : 'false'" :aria-label="`${session.title} — sessions and navigation`" title="Sessions and navigation" @click="emit('navigation')">
        <span class="nav-icon" aria-hidden="true">☰</span><svg v-if="connectionWord" class="nav-conn" :class="connectionTone" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24"
          fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M3 3l18 18M8.5 16.5a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 4-2.4M19 12.9a10 10 0 0 0-2-1.5M12 20h.01" /></svg>
        <SessionMark v-else :session="session" /><span class="title">{{ session.title }}</span></button>
      <template v-else><SessionMark :session="session" /><span class="title">{{ session.title }}</span></template>
      <span v-if="!capabilities.canWrite" class="head-role" data-head-role>{{ session.accessRole || 'Read-only' }}</span>
    </header>
    <div role="status" data-signal-notice :class="{ perm: signalNotice }">{{ signalNotice }}</div>
    <div v-if="runtimeUpdating || session.maintenanceInProgress" class="perm" role="status">Updating…</div>
    <p v-if="runtimeUpdateError && !runtimeUpdateConfirmation" role="alert">{{ runtimeUpdateError }}</p>
    <div v-if="runtimeUpdateConfirmation && capabilities.canManage && !sharedToken" role="alertdialog" aria-label="Confirm runtime update" class="perm">
      <div class="perm-text">
        <strong>Pause and resume on the current runtime image?</strong>
        <span>The hub cannot tell whether the agent is mid-turn. Pausing may interrupt its work or a pending question. The hub will check for a new save before pausing.</span>
      </div>
      <div class="perm-actions">
        <button ref="runtimeUpdateButton" class="bar-btn primary" :disabled="runtimeUpdating" @click="pauseAndResumeRuntime">Pause and resume now</button>
        <button class="bar-btn" :disabled="runtimeUpdating" @click="runtimeUpdateConfirmation = false">Cancel</button>
      </div>
    </div>
    <div v-if="pendingAccount" class="perm acct-confirm" data-account-confirm>
      <span class="ask-dot"></span>
      <div class="perm-text">
        <strong>Switch this session to “{{ pendingAccount.label }}”?</strong>
        <span class="perm-summary">The agent restarts with the other login and resumes the conversation.
          <template v-if="pendingAccount.email || pendingAccount.organization"> {{ [pendingAccount.email, pendingAccount.organization].filter(Boolean).join(' · ') }}</template></span>
      </div>
      <div class="perm-actions">
        <button class="bar-btn primary" data-account-confirm-switch :disabled="accountBusy" @click="confirmAccountSwitch">{{ accountBusy ? 'Switching…' : 'Switch' }}</button>
        <button class="bar-btn" data-account-cancel :disabled="accountBusy" @click="pendingAccountId = ''">Cancel</button>
      </div>
    </div>
    <div v-else-if="accountNote" class="perm acct-note" data-account-note>
      <span class="ask-dot msg-dot"></span>
      <div class="perm-text"><span class="msg-body">{{ accountNote }}</span></div>
      <div class="perm-actions"><button class="bar-btn" data-account-note-dismiss @click="accountNote = ''">Dismiss</button></div>
    </div>
    <div v-if="autoSwitched" class="perm acct-note" data-account-switched>
      <span class="ask-dot msg-dot"></span>
      <div class="perm-text">
        <strong>Account switched to “{{ autoSwitchedLabel }}”.</strong>
        <span class="perm-summary">The previous account hit its usage limit; the agent restarted on this one and resumed the conversation.</span>
      </div>
      <div class="perm-actions"><button class="bar-btn" data-account-switched-dismiss @click="autoSwitched = null">Dismiss</button></div>
    </div>
    <div v-if="tokenRefused" class="perm" data-setup-token-refused>
      <span class="ask-dot"></span>
      <div class="perm-text">
        <strong>Claude no longer accepts the setup token{{ currentAccount ? ` “${currentAccount.label}”` : '' }}.</strong>
        <span class="perm-summary whole">Replace it in the settings and this session restarts with the new one, or switch the session to another account.</span>
      </div>
      <div v-if="openSettings" class="perm-actions"><button class="bar-btn" data-setup-token-settings @click="openSettings('credentials')">Open settings</button></div>
    </div>
    <div v-if="extensionMissing" class="perm calm" data-extension-missing>
      <span class="ask-dot msg-dot"></span>
      <div class="perm-text"><span class="perm-summary whole">With this account, messages from other sessions arrive when the agent has finished its turn.</span></div>
      <div class="perm-actions"><button class="bar-btn" data-extension-missing-dismiss @click="dismissExtension">Dismiss</button></div>
    </div>
    <div v-if="accountAtLimit" class="perm" data-account-at-limit :data-has-alternative="hasAlternative ? 'true' : 'false'">
      <span class="ask-dot"></span>
      <div class="perm-text">
        <strong>Account at limit{{ hasAlternative ? '' : ', no other account available' }}.</strong>
        <span class="perm-summary">
          {{ hasAlternative
            ? (session.accountFailover === 'off'
              ? 'Automatic switching is off for this session — pick another account from the dropdown.'
              : 'Another account is available — pick it from the dropdown if the hub has not switched yet.')
            : `“${currentAccount?.label}” ${accountLimitLabel(currentAccount)}. The session keeps running on it; sign in with another login or wait for the reset.` }}
        </span>
      </div>
    </div>
    <!-- The Workspace says the same in its activity line and in the question notice next to the
         composer (#579); the banner stays for the terminal tab and streaming sessions. -->
    <div v-if="asking && capabilities.canWrite && isChat" class="asking" data-asking>
      <span class="ask-dot"></span>{{ asking === 'question' ? 'THE AGENT IS ASKING' : 'THE AGENT IS WAITING FOR YOUR REPLY' }} — reply below.
    </div>
    <div v-if="showMessages && sendOpen" class="messages-panel" data-send-message>
      <div class="messages-head">
        <strong>Messages</strong>
        <span class="perm-summary" data-messages-count>{{ visibleMessages.length ? `${visibleMessages.length} open` : 'nothing open' }}</span>
        <button class="ghost" data-send-message-close :disabled="sendBusy" @click="sendOpen = false; sendNote = ''">✕</button>
      </div>
      <div v-if="showSendMessage" class="perm send-card" data-send-message-form>
        <span class="ask-dot send-dot"></span>
        <div class="perm-text send-form">
          <strong>Message this agent</strong>
          <textarea v-model="sendText" rows="2" maxlength="4000" placeholder="What should the agent know or do?"
            data-send-message-text :disabled="sendBusy" @keydown.ctrl.enter.prevent="sendMessage"></textarea>
          <p v-if="unattended" class="send-note" data-send-message-unattended>
            {{ canPush ? 'This run works without a person.' : 'This run works without a person. It sees the message only if it checks its messages.' }}
            <!-- Only what this person can do here: the button is not there in every view, a routine's run cannot be
                 paused, and deleting it would delete the routine. -->
            <template v-if="canStopRun">Check the chat for how to stop the run.</template>
            <template v-else-if="canPause(session) && !session.stoppedBy">To stop it, pause or delete the session.</template>
          </p>
          <div v-if="canPush" class="send-flags">
            <label><input type="checkbox" v-model="sendPriority" data-send-message-priority :disabled="sendBusy" /> priority — request delivery during the current turn</label>
            <label><input type="checkbox" v-model="sendInterrupt" data-send-message-interrupt :disabled="sendBusy" /> interrupt — ask to stop the current work first</label>
          </div>
          <span role="status" class="perm-summary send-note" data-send-message-note>{{ sendNote }}</span>
        </div>
        <div class="perm-actions">
          <button class="bar-btn primary" data-send-message-submit :disabled="sendBusy || !sendText.trim()" @click="sendMessage">{{ sendBusy ? 'Sending…' : 'Send' }}</button>
        </div>
      </div>
      <div v-if="visibleMessages.length" class="messages-grid">
        <article v-for="m in visibleMessages" :key="m.id" class="msg-tile" :class="{ priority: m.priority, interrupt: m.interrupt }" data-agent-message
             :data-priority="m.priority ? 'true' : null" :data-delivered-via="m.deliveredVia || null">
          <header class="msg-tile-head">
            <span class="msg-from"><span class="msg-kind" :class="{ priority: m.priority }">{{ m.interrupt ? 'Interrupt' : m.priority ? 'Priority message' : 'Message' }}</span> from {{ m.from ? `agent “${m.fromTitle || m.from}”` : m.fromTitle || 'outside this project' }}</span>
            <time class="msg-time" :datetime="m.createdAt" :title="fullMessageTime(m.createdAt)">{{ messageTime(m) }}</time>
            <button class="ghost msg-dismiss" title="Dismiss" aria-label="Dismiss message" data-dismiss-message @click="dismissMessage(m.id)">✕</button>
          </header>
          <p class="msg-body" :class="{ clamped: !isExpanded(m.id) }" data-message-body>{{ m.body }}</p>
          <footer class="msg-tile-foot">
            <span class="msg-delivery" data-message-delivery>{{ FLEET_WAITING }}</span>
            <button v-if="needsClamp(m)" class="ghost msg-expand" data-message-expand :aria-expanded="isExpanded(m.id) ? 'true' : 'false'"
                    @click="toggleExpanded(m.id)">{{ isExpanded(m.id) ? 'Show less' : 'Show more' }}</button>
          </footer>
        </article>
      </div>
      <div v-else class="messages-empty" data-messages-empty>
        No messages. Other agents can write to this session.
      </div>
    </div>
    <Teleport :to="sheetPlace" :disabled="!phone || !sheetPlace">
      <DecisionBanner v-if="!sharedToken" ref="decisionBanner" :session-id="session.id" :writing="writingToAgent" @sheet="decisionSheet = $event" @done="leaveQuestions" />
    </Teleport>
    <SessionWorkspace ref="workspace" :session="session" :can-write="capabilities.canWrite" :shared-token="sharedToken"
      :initial-view="initialView" :working="turnRunning" @view-change="onViewChange" @stop="stopFromBrowser">
      <template #terminal>
        <div class="terminal-pane" data-terminal-pane>
          <div class="terminal-tabs">
            <button v-if="!isChat" type="button" :aria-pressed="terminalTab === 'agent' ? 'true' : 'false'" data-terminal-tab="agent" @click="show('agent')">Agent</button>
            <button v-if="isLive && capabilities.canShell" type="button" :aria-pressed="terminalTab === 'shell' ? 'true' : 'false'" data-terminal-tab="shell" @click="show('shell')">Your shell</button>
            <span class="bar-gap"></span>
            <!-- The description of the terminal's field says it to a screen reader. -->
            <span class="terminal-note leave-hint" :class="{ 'hard-keys': hardKeys }" aria-hidden="true" data-terminal-leave-hint><kbd>F6</kbd> to controls</span>
            <!-- Only where it is true: an owner or collaborator types into the agent's terminal. -->
            <span v-if="!capabilities.canWrite" class="terminal-note" data-terminal-read-along>Read along</span>
            <!-- The terminal has no composer (#649): a file takes the path a pasted image takes. -->
            <template v-if="terminalAttach">
              <input ref="attachInput" class="file-input" type="file" multiple tabindex="-1" aria-hidden="true" data-terminal-attach-input
                @change="attachToTerminal($event.target.files); $event.target.value = ''">
              <ComposerIconButton data-terminal-attach aria-label="Attach files" title="Attach files — or paste an image into the terminal"
                @click="attachInput?.click()" />
            </template>
          </div>
          <TerminalPane v-if="!isChat" ref="agentTerminal" v-show="terminalTab === 'agent'"
            :session="session" :shared-token="sharedToken" :readonly="!capabilities.canWrite" kind="agent"
            :active="terminalShown && terminalTab === 'agent'" @leave="leaveTerminal" @status="statuses.agent = $event"
            @menu="onCliMenu" @suggestion="promptSuggestion = $event" @activity="agentActivity = $event" @persistence="onPersistence" @handover="handoverProblem = $event.failed ? $event : null" />
          <TerminalPane v-if="isLive && capabilities.canShell && shellOpened" ref="shellTerminal" v-show="terminalTab === 'shell'"
            :session="session" kind="shell" :active="shellActive" @leave="leaveTerminal" @status="statuses.shell = $event" />
        </div>
      </template>
      <div class="terminal-stack" @scroll.capture.passive="onReading">
        <button v-if="barsHidden" type="button" class="show-bars" :aria-label="canCompose || canTask ? 'Write a message' : capabilities.canWrite ? 'Show the controls' : 'Read-only: show the controls'" :class="{ worded: !capabilities.canWrite }" data-show-bars @click="showBars"><NavIcon :name="canCompose || canTask ? 'chat' : 'up'" /><span v-if="!capabilities.canWrite">Read-only</span></button>
        <ConversationTimeline v-if="!isChat" ref="timeline" @find-covered="find()" :key="session.id" :session-id="session.id" :shared-token="sharedToken" :items="transcriptItems" :loading="transcriptBusy" :starting="conversationStarting"
          :error="transcriptError" :empty-text="session.mode === 'Scheduled' ? 'No conversation yet. It appears here after this routine has run.' : undefined" :source="conversation?.source" :can-quote="canCompose" :inviting="canTask"
          :start-index="conversation?.source === 'native' ? conversation.offset : 0" :has-earlier="conversation?.offset > 0" @load-earlier="loadEarlier" :pending="pendingItems" @retry="loadTranscript" @quote="quoteMessage" @dismiss-pending="dismissPending" @send-pending="sendPendingNow"
          :decided="decidedPermissions" :steps="steps" />
        <WorkspaceStream v-if="isChat" ref="stream" :conversation="voiceOffer" @converse="startVoice" @converse-refused="startVoice" @entries="streamed = $event" :dictation="voiceMode" :session="session" :shared-token="sharedToken" :readonly="!capabilities.canWrite" @status="statuses.agent = $event" @activity="agentActivity = $event">
          <!-- The session's controls and the Shell drawer's toggle sit in the chat composer's row too
               (#665), as in the terminal session's composer (#579): a row of their own under it cost
               a line of conversation. -->
          <template #activity>
            <WorkspaceActivity v-if="!viewerApproval" :class="{ 'said-below': activityRepeated }" v-bind="workspaceActivity" :can-respond="capabilities.canWrite" :can-interrupt="canCompose" @interrupt="interruptStalledTurn" />
          </template>
          <template v-if="chatComposer" #controls>
            <AutoApproveToggle v-if="showAutoApprove" :on="autoApprove" :busy="autoApproveBusy" :run-as-root="!!session.runAsRoot"
              :can-toggle="canToggleAutoApprove" @toggle="toggleAutoApprove" />
          </template>
          <template v-if="chatComposer" #model>
            <SessionModelSwitch :effort="agentActivity.effort" :effort-dropped="agentActivity.effortDropped" v-if="showModelSwitch" placement="up" :session="session" :busy="modelSwitchBusy" @switched="emit('runtime-updated')" />
            <SessionAccount v-if="showModelSwitch" v-bind="accountProps" @choose="chooseAccount" />
          </template>
        </WorkspaceStream>
        <WorkspaceActivity v-if="!isChat && !viewerApproval" :class="{ 'said-below': activityRepeated && !canStopRun }" v-bind="workspaceActivity" :can-respond="capabilities.canWrite" :can-interrupt="canCompose" @interrupt="interruptStalledTurn">
          <template v-if="canStopRun" #stop>
            <StopRun :key="session.id" :session="session" @refresh="emit('runtime-updated')" />
          </template>
        </WorkspaceActivity>
        <CliSignInNotice v-if="!isChat && cliMenu?.kind === 'signin'" :menu="cliMenu" :agent="session.agent" :can-answer="capabilities.canWrite && isLive" :send="sendSignInCode"
          @retry="retrySignIn" @continue="retrySignIn" @cancel="cancelCliMenu" @open-terminal="show('agent')" />
        <CliMenuNotice v-else-if="!isChat && questionMenu" :menu="questionMenu" :auto-approve="autoApprove" :can-answer="capabilities.canWrite && isLive" :readonly="!capabilities.canWrite"
          @choose="answerCliMenu" @answer="answerCliMenuText" @step="stepCliMenu" @confirm="confirmCliMenu" @back="backToAnswers" @page="pageDialog" @cancel="cancelCliMenu" @open-terminal="show('agent')" />
        <!-- Not behind a share link: a link names no person, and the record says who answered. -->
        <SecretRequestCard v-if="!sharedToken" ref="secretCard" :session="session" @open="secretsAsked = $event" @past="secretsPast = $event" @done="leaveQuestions(false)" @restarted="emit('runtime-updated')" />
        <!-- Pending approvals sit next to the composer (#579), one compact row each, in the warning
             colour: where the answer is typed, and impossible to miss without a banner over the
             conversation. Decided ones leave a line in the conversation instead. -->
        <div v-if="pendingPermissions.length" class="approvals" role="region" aria-label="Approvals waiting" data-approvals>
          <div v-for="p in pendingPermissions" :key="p.id" role="group" :aria-label="permissionTitle(p.tool)" class="perm approval" :class="{ detailed: requestedCall(p.id) }" data-approval :data-expanded="expandedPermissions.has(p.id) || requestedCall(p.id) ? 'true' : null">
            <span class="ask-dot"></span>
            <div class="perm-text">
              <strong>{{ permissionTitle(p.tool) }}</strong>
              <ApprovalDetails v-if="requestedCall(p.id)" :approval="{ ...requestedCall(p.id), tool: '' }" />
              <button v-else-if="p.summary" type="button" class="perm-summary" data-approval-details :aria-expanded="expandedPermissions.has(p.id) ? 'true' : 'false'"
                :title="expandedPermissions.has(p.id) ? 'Show less' : 'Show all'" @click="togglePermissionDetails(p.id)">{{ visibleText(p.summary) }}</button>
            </div>
            <div class="perm-actions">
              <button class="bar-btn primary" @click="decidePermission(p.id, 'allow')">Allow</button>
              <!-- The two answers to this request first, then the ones that change what is asked later. -->
              <button class="bar-btn danger" @click="decidePermission(p.id, 'deny')">Deny</button>
              <button class="bar-btn" title="Allow, and do not ask again for this tool" @click="decidePermission(p.id, 'allowAlways')">Always allow</button>
              <button v-if="capabilities.canManage && !sharedToken" class="bar-btn" data-auto-approve
                      :disabled="autoApproveBusy" :title="autoApproveHint" :aria-expanded="confirmingAllowAll ? 'true' : 'false'"
                      @click="confirmingAllowAll = !confirmingAllowAll">Allow everything</button>
            </div>
          </div>
          <div v-if="confirmingAllowAll" class="perm approval allow-all-confirm" role="alertdialog" :aria-label="AUTO_APPROVE_QUESTION"
            data-auto-approve-confirm @keydown.esc="confirmingAllowAll = false">
            <span class="ask-dot"></span>
            <div class="perm-text">
              <strong>{{ AUTO_APPROVE_QUESTION }}</strong>
              <span class="perm-summary" :class="{ root: session.runAsRoot }">{{ autoApproveWarning(!!session.runAsRoot) }}</span>
            </div>
            <div class="confirm-actions">
              <button class="bar-btn danger" data-auto-approve-confirm-on :disabled="autoApproveBusy" @click="confirmAllowAll">Turn on</button>
              <button class="bar-btn" data-auto-approve-confirm-cancel @click="confirmingAllowAll = false">Cancel</button>
            </div>
          </div>
        </div>
        <!-- A streaming session has no conversation toolbar; its strip keeps the shell and the controls. -->
        <div v-if="isChat && !chatComposer && (showModelSwitch || showAutoApprove)" class="drawer-toolbar">
          <SessionModelSwitch :effort="agentActivity.effort" :effort-dropped="agentActivity.effortDropped" v-if="showModelSwitch" placement="up" :session="session" :busy="modelSwitchBusy" @switched="emit('runtime-updated')" />
          <SessionAccount v-if="showModelSwitch" v-bind="accountProps" @choose="chooseAccount" />
          <AutoApproveToggle v-if="showAutoApprove" :on="autoApprove" :busy="autoApproveBusy" :run-as-root="!!session.runAsRoot"
            :can-toggle="canToggleAutoApprove" @toggle="toggleAutoApprove" />
        </div>
        <ConversationPanel v-if="voice" :conversation="voice" :sources="voice.sources" :can-stop-agent="turnRunning || isChat" @attention="showAttention" @left="leaveVoice" />
        <WorkspaceComposer v-if="composerShown"
          :dictation="voiceMode" :conversation="voiceOffer" @converse="startVoice" @converse-refused="startVoice"
          ref="composer" :session-id="session.id" :enabled="canCompose" :queueable="canTask && !canCompose" :working="turnRunning"
          :suggestion="canCompose && !questionMenu && agentActivity.state !== 'working' ? promptSuggestion : ''" :send="sendWorkspaceMessage" :interrupt="interruptWorkspaceAgent" @sent="onComposerSent" :load-commands="sharedToken ? undefined : loadAgentCommands"
          :attach="sharedToken ? undefined : attachWorkspaceFiles">
          <template #controls>
            <AutoApproveToggle v-if="controlsAt === 'composer' && showAutoApprove" :on="autoApprove" :busy="autoApproveBusy" :run-as-root="!!session.runAsRoot"
              :can-toggle="canToggleAutoApprove" @toggle="toggleAutoApprove" />
          </template>
          <template #model>
            <SessionModelSwitch :effort="agentActivity.effort" :effort-dropped="agentActivity.effortDropped" v-if="controlsAt === 'composer' && showModelSwitch" placement="up" :session="session" :busy="modelSwitchBusy" @switched="emit('runtime-updated')" />
            <SessionAccount v-if="controlsAt === 'composer' && showModelSwitch" v-bind="accountProps" @choose="chooseAccount" />
          </template>
        </WorkspaceComposer>
        <p v-if="watching && !isStopped" class="watching" role="status" data-watching>Read-only{{ viewerApproval ? ' · Waiting for the owner to approve a tool' : waitsForOthers ? ' · Waiting for the owner or a collaborator' : '' }}</p>
        <div v-if="isStopped" class="session-input-state" data-session-input-state>
          <SessionStoppedNotice :session="session" :shared-token="sharedToken" :conversation-empty="conversationEmpty" @resume="$emit('resume', $event)" @memory-limit="$emit('edit', session.id, 'memoryLimit')" @failure-details="problemsMenu?.open()" />
          <ConvertSessionCard v-if="showConvert" :session="session" @converted="onConverted" />
        </div>
      </div>
    </SessionWorkspace>
    <div ref="sheetPlace" class="sheet-place"></div>
    <!-- The session bar sits under the conversation (#648): the controls are where the composer is,
         and the whole height above goes to the conversation or the terminal. It spans the Files and
         Browser panes too, so nothing in it hides when a phone shows one of them instead of the agent. -->
    <!-- pointerdown is prevented so a tap does not take focus from the terminal: on a phone that
         closed the on-screen keyboard after every key. -->
    <div v-if="terminalKeys" class="term-keys" role="toolbar" aria-label="Terminal keys" data-terminal-keys>
      <button v-for="key in TERMINAL_KEYS" :key="key.label" type="button" class="term-key" :aria-label="key.name" :title="key.name"
        :data-terminal-key="key.name" @pointerdown.prevent @click="sendTerminalKey(key)">{{ key.label }}</button>
      <span class="bar-gap"></span>
      <AutoApproveToggle v-if="showAutoApprove" class="narrow-only-inline" :on="autoApprove" :busy="autoApproveBusy"
        :run-as-root="!!session.runAsRoot" :can-toggle="canToggleAutoApprove" @toggle="toggleAutoApprove" />
    </div>
    <div ref="sessionBar" class="session-bar" role="region" aria-label="Session controls" data-session-bar :data-bar-compact="barCompact ? '' : null">
      <!-- The session's mark and name, as in the sidebar; the state in words is the mark's neighbour in
           ⋯ and on wide views. -->
      <div class="bar-title" :class="{ link: sharedToken }" data-bar-title>
        <SessionMark :session="session" />
        <span class="title" :title="session.title">{{ session.title }}</span>
        <span class="bar-status" data-bar-status>{{ statusLabel(session) }}</span>
      </div>
      <span class="conn" :class="connectionTone" role="status" :aria-label="connectionLabel" :title="connectionLabel" data-connection-status
        :data-state="connectionText || null"><template v-if="connectionWord"><svg class="conn-icon" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24"
          fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path v-if="connectionTone === 'down'" d="M3 3l18 18M8.5 16.5a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 4-2.4M19 12.9a10 10 0 0 0-2-1.5M12 20h.01" />
          <path v-else d="M12 3a9 9 0 1 0 9 9" /></svg><span class="conn-text">{{ connectionWord }}</span></template></span>
      <span v-if="!capabilities.canWrite" class="readonly"  role="img" :aria-label="sharedToken ? 'Shared session, read-only' : 'Read-only'" title="Read-only"><svg class="readonly-mark" aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.500 8h9v7h-9zM6.500 8V5.500a2.500 2.500 0 0 1 5 0V8" /></svg><span class="readonly-text"><span v-if="sharedToken" class="link-cue" aria-hidden="true">↗ </span>Read-only</span></span>
      <!-- Who shared it and as what, where there is room (council S4); the menu has it always. -->
      <!-- Gives way with the compact bar too: at 600 px it pushed ⋯ past the right edge of a share link's bar. -->
      <span v-if="sharedToken && (session.accessRole || session.sharedBy) && !barCompact" class="share-attrib wide-only" data-share-attribution>{{ [session.accessRole, session.sharedBy && `shared by ${session.sharedBy}`].filter(Boolean).join(' · ') }}</span>
      <!-- A Workspace without a composer (a Viewer, a stopped or autonomous session): the controls that
           sat in the conversation's toolbar until #712. In ⋯ when the bar is compact (barCompact). -->
      <template v-if="controlsAt === 'toolbar' && !barCompact">
        <SessionModelSwitch :effort="agentActivity.effort" :effort-dropped="agentActivity.effortDropped" v-if="showModelSwitch" placement="up" :session="session" :busy="modelSwitchBusy" @switched="emit('runtime-updated')" />
        <SessionAccount v-if="showModelSwitch" v-bind="accountProps" @choose="chooseAccount" />
        <AutoApproveToggle v-if="showAutoApprove" :on="autoApprove" :busy="autoApproveBusy" :run-as-root="!!session.runAsRoot"
          :can-toggle="canToggleAutoApprove" @toggle="toggleAutoApprove" />
      </template>
      <span class="bar-gap"></span>
      <nav class="tabs" aria-label="View">
        <button v-for="pane in panes" :key="pane.name" type="button" :class="{ on: view === pane.name }" :aria-pressed="view === pane.name ? 'true' : 'false'"
          :aria-label="pane.name === 'chat' && answerBehindPane ? `Chat — ${answerBehindPane}` : pane.label" :title="pane.name === 'chat' && answerBehindPane ? answerBehindPane : pane.name === 'terminal' && !isChat && isLive && capabilities.canShell ? 'Terminal — the agent’s, and your own shell' : pane.label" :data-view="pane.name" :draggable="pane.name === 'browser' ? 'true' : undefined"
          @dragend="endPaneDrag($event, pane.name)" @click="pressPane(pane.name, $event)"><NavIcon :name="pane.name" /><span class="tab-text">{{ pane.label }}</span><span v-if="pane.name === 'chat' && answerBehindPane" class="tab-mark" aria-hidden="true" data-chat-waiting>!</span></button>
      </nav>
      <span class="bar-gap"></span>
      <!-- Find moved here from the toolbar above the conversation (#712); the row it opens floats over
           the conversation's bottom edge. In ⋯ when the bar is compact: as a 44 px button here it
           wrapped the phone bar for the owner, a Viewer and a share link alike. -->
      <button v-if="!isChat && !barCompact" type="button" class="bar-btn icon-btn find-toggle" data-find-toggle aria-label="Find in conversation"
        :title="`Find in conversation (${findShortcut})`" :aria-keyshortcuts="findShortcut === '⌘F' ? 'Meta+F' : 'Control+F'" :aria-expanded="timeline?.findOpen ? 'true' : 'false'"
        @click="find({ toggle: true })"><svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
          stroke-linecap="round"><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></svg></button>
      <template v-if="capabilities.canManage">
        <button v-if="canPause(session)" class="bar-btn icon-btn wide-only" aria-label="Pause" title="Pause" @click="$emit('pause', session.id)"><NavIcon name="pause" /></button>
        <button v-if="session.canResume" class="bar-btn icon-btn wide-only" aria-label="Resume" title="Resume" @click="$emit('resume', session.id)"><NavIcon name="play" /></button>
        <button class="bar-btn icon-btn wide-only" aria-label="Share session" title="Share session" :aria-expanded="shareOpen ? 'true' : 'false'" data-share-toggle
          @click="shareOpen = !shareOpen; localOpen = false"><NavIcon name="share" /></button>
      </template>
      <SessionMenu v-if="problemCount" ref="problemsMenu" class="problems" placement="up" data-session-problems @open-change="open => open || (secretNote?.disarm(), settingsNote?.disarm())"
        :label="`${problemCount} session problem${problemCount === 1 ? '' : 's'}`">
        <template #trigger><span class="warning" aria-hidden="true">⚠ {{ problemCount }}</span></template>
        <div v-if="startupFailure" class="menu-info" data-startup-failure-problem>
          <SessionStartupFailure compact :reason="startupFailure" :failed="session.phase === 'Failed'" />
        </div>
        <RepositorySettingsNote v-if="managesSession" ref="settingsNote" :session="session" @restarted="emit('runtime-updated')" />
        <SecretRestartNote v-if="secretProblems" ref="secretNote" menu :session="session" @restarted="emit('runtime-updated')" />
        <div v-for="p in gitSignIn.refused.value" :key="p.id" class="menu-info" :data-git-sign-in="p.id">
          <strong>{{ p.displayName }} sign-in expired</strong>
          <span>{{ p.displayName }} no longer accepts your stored sign-in, so git and the CLI fail against it. The running session picks up a new sign-in without a restart.</span>
          <button type="button" class="menu-item" data-git-sign-in-button @click="gitSignIn.signIn(p)">Sign in to {{ p.displayName }} again</button>
          <small v-if="gitSignIn.error.value" class="problem-error" role="alert">{{ gitSignIn.error.value }}</small>
        </div>
        <RuntimeMcpNote v-if="runtimeMcpProblems.length" :problems="runtimeMcpProblems" />
        <ProjectMcpNote v-if="projectMcpProblems.length" :problems="projectMcpProblems" :routine="session.mode === 'Scheduled'" />
        <div v-if="saveWarning" class="menu-info" data-save-warning>
          <strong>Conversation save</strong>
          {{ saveWarning }}
          <span v-if="session.warningSaveTime">Last saved {{ saveTime(session.warningSaveTime) }}</span>
        </div>
        <div v-if="historyGap" class="menu-info" data-history-gap>
          <strong>Conversation history has a gap</strong>
          The restored conversation does not overlap the saved history. Earlier messages could not be joined. The agent may be missing context.
        </div>
        <div v-if="stateWithheld" class="menu-info" data-state-withheld>
          <strong>State not saved</strong>
          The privacy check found sign-in data or could not finish. Wait for the next successful save before restarting.
        </div>
        <div v-if="replacementPending" class="menu-info">
          <strong>Provider replacement pending</strong>
          Input will resume when the new provider confirms the handover.
          <button v-if="managesSession" type="button" class="menu-item" data-menu-closes @click="providerSwitch?.toggle()">View replacement</button>
        </div>
        <div v-if="handoverProblem" class="menu-info" data-handover-failed>
          <strong>Context handover delayed</strong>
          The new conversation has not received the handover<template v-if="handoverProblem.next">, but {{ handoverProblem.next }}</template>.
          <button v-if="!isChat" type="button" class="menu-item" data-menu-closes @click="show('agent')">Check agent terminal</button>
        </div>
      </SessionMenu>
      <SessionMenu ref="sessionMenu" placement="up" :attention="menuAttention" @open-change="open => { actionsOpen = open; if (!open) settingsInfo?.disarm() }">
        <!-- What the old header said about the session next to its title (#648). -->
        <div class="menu-info" data-session-info>
          <strong class="menu-title" role="heading" aria-level="2">{{ session.title }}</strong>
          <span class="menu-meta">
            <span class="st" :style="{ color: statusStyle(session).color }" :title="questionTooltip(session) || null" data-session-status>{{ statusLabel(session) }}</span>
            <span v-if="session.mode && modeLabel(session.mode) !== statusLabel(session)" data-menu-mode> · {{ modeLabel(session.mode) }}</span>
            <span v-if="converted" class="converted" data-converted-from> ({{ converted }})</span>
            <span v-if="session.agent"> · {{ session.agent }}<template v-if="session.authMode"> / {{ authLabel(session.authMode) }}</template></span>
          </span>
          <ControlHistory v-if="actionsOpen && managesSession && session.mode !== 'Scheduled'" :key="session.id" :id="session.id" />
          <span v-if="repoLabel" class="menu-meta mono">{{ repoLabel }}</span>
          <span v-if="session.mode === 'Scheduled' && session.modelEffort" class="menu-meta">Scheduled thinking effort · {{ session.modelEffort }}</span>
          <span v-if="session.schedule" class="menu-meta cron">▶ {{ session.schedule }} {{ session.timeZone || 'Etc/UTC' }}</span>
          <!-- Two lines and its own Edit link (#728 review): on a phone the task pushed Edit session
               below the menu's fold. -->
          <SessionTask v-if="session.mode !== 'Interactive' && session.prompt" :text="session.prompt" :lines="2" class="menu-task">
            <button v-if="session.mode === 'Scheduled' && capabilities.canManage" type="button" data-menu-closes data-task-edit
              @click="$emit('edit', session.id)">Edit task</button>
          </SessionTask>
          <span v-if="session.expiresAt" class="menu-meta expires" :class="{ soon: deletesSoon(session, now) }" data-expires-at>{{ deletesWhen(session, now) }}</span>
          <span v-if="sharedToken" class="menu-meta shared" data-shared-info>Shared session<template v-if="session.accessRole"> · {{ session.accessRole }}</template><template v-if="session.sharedBy"> · shared by {{ session.sharedBy }}</template></span>
          <span v-else-if="session.sharedBy" class="menu-meta shared" data-shared-info>shared by {{ session.sharedBy }}</span>
          <!-- What the toolbar's label said (#712): this conversation is recovered from the terminal,
               not the CLI's own record. The usual case needs no line. -->
          <span v-if="!isChat && conversation?.source && conversation.source !== 'native'" class="menu-meta" data-menu-conversation-source>Conversation from terminal history</span>
          <!-- Read-only (#684): the grants are changed in Edit session, where each row shows the same. -->
          <details v-if="effectiveSecrets.length" class="menu-secrets" data-session-secrets>
            <summary>Secrets ({{ effectiveSecrets.length }})</summary>
            <span v-for="secret in effectiveSecrets" :key="secret.id" class="menu-meta" :data-session-secret="secret.id"><code>{{ secret.name }}</code> · {{ secret.delivery }} · {{ secret.provenance }} · {{ secret.inheritToChildren ? 'inherits to children' : 'this session only' }}<template v-if="secret.notice"> · {{ secret.notice }}</template></span>
          </details>
        </div>
        <div class="settings-info">
          <RepositoryCommandsNote v-if="managesSession" :session="session" />
          <RepositorySettingsNote v-if="managesSession" ref="settingsInfo" menu :session="session" @restarted="emit('runtime-updated')" />
        </div>
        <button type="button" class="menu-item" data-message-queue aria-haspopup="dialog" @click="openQueue">
          Message queue <span class="msg-badge">{{ queueCount }}</span>
        </button>
        <!-- First when the bar has no room for find's own button (#712). -->
        <button v-if="!isChat && barCompact" type="button" class="menu-item" data-find-menu
          @click="sessionMenu.close({ refocus: true }); find()"><svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></svg>Find in conversation</button>
        <!-- Where the bar is too narrow to hold them, the session's own actions are in here rather
             than pushing the bar onto a second line; CSS displays one of each pair. -->
        <template v-if="capabilities.canManage">
          <button v-if="canPause(session)" type="button" class="menu-item narrow-only" data-menu-closes data-menu-pause @click="sessionMenu.close({ refocus: true }); $emit('pause', session.id)">❚❚ Pause</button>
          <button v-if="session.canResume" type="button" class="menu-item narrow-only" data-menu-closes data-menu-resume @click="$emit('resume', session.id)">▶ Resume</button>
          <!-- In the menu on a phone: as a 44 px icon in the bar it left the session's name "R…"
               (council S1 over S9). -->
          <button type="button" class="menu-item narrow-only" data-menu-closes data-menu-share :aria-expanded="shareOpen ? 'true' : 'false'" @click="shareOpen = !shareOpen; localOpen = false">↗ Share</button>
        </template>
        <div v-if="showAccountSwitch" class="menu-acct" data-account-switch>
          <label class="menu-label" :for="`acct-${session.id}`">Account</label>
          <select :id="`acct-${session.id}`" data-account-select :value="pendingAccountId || currentAccountId" :disabled="accountBusy"
            aria-label="Provider account of this session" @change="chooseAccount">
            <option v-for="a in accountList" :key="a.id" :value="a.id" :data-account-option="a.id"
              :data-account-exhausted="isAccountExhausted(a) ? 'true' : null" :title="accountOptionLabel(a)">{{ accountShortLabel(a, accountList) }}{{ isAccountExhausted(a) ? ` (${accountLimitLabel(a)})` : '' }}</option>
          </select>
          <span v-if="currentAccountIdentity" class="menu-hint" data-account-identity :title="currentAccountIdentity">{{ currentAccountIdentity }}</span>
        </div>
        <button v-if="capabilities.canManage && !sharedToken" type="button" class="menu-item" data-menu-closes data-provider-switch-open
          @click="providerSwitch?.toggle()">{{ replacementPending ? 'Provider replacement…' : 'Switch provider…' }}</button>
        <button v-if="!hasRepo" type="button" class="menu-item" data-menu-closes data-open-changes @click="pressPane('changes', $event)">Changes</button>
        <button v-if="secretsPast && !sharedToken" type="button" class="menu-item" data-secret-record @click="openSecretRecord">Secret requests ({{ secretsPast }})</button>
        <div v-if="controlsAt === 'toolbar' && barCompact && (showModelSwitch || showAutoApprove)" class="menu-controls" data-menu-session-controls>
          <SessionModelSwitch :effort="agentActivity.effort" :effort-dropped="agentActivity.effortDropped" v-if="showModelSwitch" placement="inline" :session="session" :busy="modelSwitchBusy" @switched="emit('runtime-updated')" />
          <!-- The account the session runs on, as in the bar; the switch below it exists only for a
               running session with two accounts, and without this a stopped or autonomous session
               on a phone named only its billing type (review of #713). -->
          <SessionAccount v-if="showModelSwitch && !showAccountSwitch" v-bind="accountProps" data-menu-account />
          <AutoApproveToggle v-if="showAutoApprove" placement="inline" :on="autoApprove" :busy="autoApproveBusy" :run-as-root="!!session.runAsRoot"
            :can-toggle="canToggleAutoApprove" @toggle="toggleAutoApprove" />
        </div>
        <template v-if="capabilities.canManage">
          <button v-if="showMessages" type="button" class="menu-item" data-menu-closes data-send-message-toggle :class="{ on: sendOpen }"
            :aria-pressed="sendOpen ? 'true' : 'false'" @click="sendOpen = !sendOpen">✉ Messages<span v-if="visibleMessages.length" class="msg-badge" data-message-badge>{{ visibleMessages.length }}</span></button>
          <button type="button" class="menu-item" data-menu-closes data-edit-session @click="$emit('edit', session.id)">✎ Edit session</button>
          <button v-if="(session.agent || 'Claude') === 'Claude' && !sharedToken" type="button" class="menu-item" data-menu-closes data-continue-locally-toggle
            :class="{ on: localOpen }" @click="localOpen = !localOpen; shareOpen = false">⇩ Continue locally</button>
        </template>
        <div v-if="session.outdatedImage" class="menu-outdated">
          <span class="menu-hint" data-outdated-image>outdated image</span>
          <button v-if="capabilities.canManage && !sharedToken" type="button" class="menu-item" data-menu-closes :disabled="runtimeUpdating || session.maintenanceInProgress" @click="updateRuntime">Update now</button>
        </div>
      </SessionMenu>
      <MessageQueueDialog v-if="queueOpen" :items="queue" :phase="session.phase" :working="agentActivity.state === 'working'"
        :loading="showMessages && !queueLoaded" :error="queueError" :owner="showMessages"
        :count="queueCount" :total="hubTotal" :offset="queueOffset" :page-size="pageSize"
        @resolve-draft="(draft, discard) => composer?.resolveDraft(draft, discard)" @page="refreshMessages" @send="sendPendingNow" @close="closeQueue" />
      <ProviderSwitch v-if="capabilities.canManage && !sharedToken" ref="providerSwitch" :trigger="false" :session="session"
        @updated="emit('runtime-updated')" @pending="providerPending = $event" />
      <div v-if="localOpen" ref="localPop" class="share-pop" role="dialog" aria-label="Continue locally" data-continue-locally-pop
        @keydown="trapKeydown($event, localPop, () => closePopover('local'))">
        <div class="share-head"><span>Continue locally</span><button class="ghost" aria-label="Close" @click="closePopover('local')">✕</button></div>
        <ContinueLocallyDialog :session="session" @close="closePopover('local')" @changed="$emit('transferred')" />
      </div>
      <div v-if="shareOpen" ref="sharePop" class="share-pop" role="dialog" aria-label="Share session" data-share-pop
        @keydown="trapKeydown($event, sharePop, () => closePopover('share'))">
        <div class="share-head"><span>Share session</span><button class="ghost" aria-label="Close" @click="closePopover('share')">✕</button></div>
        <ShareSessionDialog embedded :session="session" @close="closePopover('share')" />
      </div>
    </div>
  </div>
</template>
<style scoped>
.term-wrap { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; padding-bottom: var(--keyboard-inset, 0px); background: var(--sidebar); container-type: inline-size; container-name: session-view; }
/* One row at every width (#551): the controls that do not fit go into the "⋯" menu, not onto a
   second line, so the conversation above keeps a fixed bottom edge. The container query (at the
   end of the sheet) sizes the controls by the view's own width, which the sidebar changes
   without the viewport changing. At the bottom since #648; the phone's home indicator gets its
   inset below it. */
.session-bar { flex: none; display: flex; align-items: center; gap: 2px; padding: 7px 14px calc(7px + max(0px, env(safe-area-inset-bottom, 0px) - var(--keyboard-inset, 0px))); background: var(--sidebar); position: relative; flex-wrap: nowrap; min-width: 0; }
.session-bar > * { flex-shrink: 0; }
.bar-gap { flex: 1 1 0; min-width: 0; }
/* The conversation is a sheet on the sidebar's ground, rounded where the two meet. */
.term-wrap > :deep(.workspace-shell) { overflow: hidden; border-radius: 0 0 0 20px; background: var(--bg); }
.conn { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.conn.pending { color: var(--warn); }
.conn.down { color: var(--danger); }
/* Healthy or idle takes no room, but stays a live region so a lost connection is announced. */
.conn.ok, .conn.none { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.show-bars { display: none; }
/* Takes the focus after the last answer (leaveQuestions). */
.terminal-stack :deep(.message-composer:focus-visible) { outline: 2px solid var(--accent); outline-offset: -2px; border-radius: 18px; }
.phone-head { display: none; flex: none; align-items: center; gap: 10px; box-sizing: border-box; height: 48px; padding: 0 8px; border-bottom: 1px solid var(--border); background: var(--bg); }
.nav-toggle { display: flex; flex: 1; min-width: 0; min-height: 44px; padding: 0 8px; gap: 10px; align-items: center; border: none; border-radius: 10px; background: none; color: var(--muted); font-size: 16px; }
.nav-toggle:hover, .nav-toggle[aria-expanded='true'] { background: var(--panel-2); color: var(--text); }
.nav-icon, .nav-conn { flex: none; }
.nav-conn.pending { color: var(--warn); }
.nav-conn.down { color: var(--danger); }
/* The provider switch is only the anchor of its panel here; as a box it took a slot (and a gap) in
   a row that has none to spare on a phone. */
.session-bar > :deep(.provider-switch.bare) { display: contents; }
.bar-status { display: none; color: var(--muted); font-size: 14px; white-space: nowrap; }
.share-attrib { color: var(--muted-2); font-size: 12px; white-space: nowrap; }
.term-keys { display: none; flex: none; align-items: center; gap: 6px; padding: 4px 12px; border-top: 1px solid var(--border); background: var(--bg); overflow-x: auto; }
/* A key is as wide as its label: with min-width set, a flex item may otherwise shrink under its text
   and "Ctrl-C" ran over its border into the next key. */
.term-key { flex: none; min-width: 44px; min-height: 36px; padding: 0 8px; border-radius: 9px; font: 600 13px var(--mono); white-space: nowrap; }
/* .term-wrap raises these above a child component's own display rule (the icon button's grid). */
.term-wrap .narrow-only-inline { display: none; }
/* The composer's icon button, reused for Attach, takes its size from the place it sits in: with a
   pointer the bar's 26 px, like its other buttons and the composer's controls (#665). Its hit
   area is the drawn square: the rounded corners are not hit-tested as part of the button. */
.session-bar { --composer-target: 40px; }
/* Not the key row's --composer-hit: set here it also beat style.css's 44 px for a finger. */
.term-keys, .terminal-tabs { --composer-target: 40px; }
.terminal-tabs { --composer-hit: 24px; }
/* The title gives way first, down to a floor: a zero min-width let the flex row squeeze the
   session name to its first letter. */
.bar-title { display: flex; align-items: center; gap: 10px; min-width: 48px; max-width: 34%; flex: 0 100 auto; overflow: hidden; }
.title { min-width: 0; font-family: var(--display); font-size: 17px; font-weight: 500; color: var(--strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-input { display: none; }
/* Pointer targets are at least 24 px high (WCAG 2.2 target size, minimum). */
.tabs button, .bar-btn { min-height: 40px; }
.menu-item.narrow-only { display: none; }
/* The model, account and auto approve of a Workspace without a composer, in ⋯ where the bar has no
   room (#712). */
.menu-controls { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; padding: 6px 10px 8px; margin-bottom: 2px; border-bottom: 1px solid var(--border-2); }
.warning { color: var(--warn); font-size: 12px; white-space: nowrap; }
/* :deep, because some entries come from child components (SecretRestartNote, the startup failure). */
.problems :deep(.menu-info) { display: flex; flex-direction: column; gap: 3px; padding: 6px 10px 8px; margin-bottom: 2px; border-bottom: 1px solid var(--border-2); font-size: 13px; line-height: 1.5; color: var(--text); overflow-wrap: anywhere; }
.problems :deep(.menu-info:last-child) { border-bottom: none; }
.problems :deep(.menu-item), .settings-info :deep(.menu-item) { display: flex; align-items: center; width: 100%; min-height: 24px; padding: 7px 0; border: none; border-radius: 8px; background: none; color: var(--accent); font-size: 12px; text-align: left; }
.problems :deep(.menu-item:hover), .problems :deep(.menu-item:focus-visible), .settings-info :deep(.menu-item:hover), .settings-info :deep(.menu-item:focus-visible) { background: var(--panel-2); }
.problems :deep(.menu-item.armed) { color: var(--warn); }
.problems :deep(.menu-info code) { font-family: var(--mono); font-size: 12px; }
.problem-error { color: var(--danger); font-family: var(--mono); font-size: 11px; }
.menu-secrets summary { min-height: 24px; line-height: 24px; cursor: pointer; }
.menu-secrets .menu-meta { display: block; margin-top: 2px; }
.menu-secrets code { font-family: var(--mono); font-size: 11px; }
.problems :deep(.panel) { max-width: min(320px, calc(100vw - 80px)); }
.menu-info { display: flex; flex-direction: column; gap: 3px; padding: 6px 10px 8px; margin-bottom: 2px; border-bottom: 1px solid var(--border-2); font-size: 11px; color: var(--muted-3); max-width: 300px; }
.menu-task { margin: 2px 0; }
.menu-title { font-family: var(--display); font-size: 13px; color: var(--strong); overflow-wrap: anywhere; }
.menu-meta { overflow-wrap: anywhere; }
.menu-item { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 10px; border: none; border-radius: 8px; background: none; color: var(--text); font-size: 12px; text-align: left; white-space: nowrap; }
.menu-item:hover, .menu-item:focus-visible { background: var(--panel-2); }
.menu-item.on { background: var(--soft); color: var(--strong); }
/* A long model name in the bar is cut, not given the row (#712). */
.session-bar > :deep(.model-switch) .chip { max-width: 220px; }
.menu-controls > [data-session-account] { display: inline-flex; align-items: center; max-width: 100%; }
.menu-acct { display: flex; flex-direction: column; gap: 4px; padding: 6px 10px 8px; margin-bottom: 2px; border-bottom: 1px solid var(--border-2); }
.menu-acct select { width: 100%; padding: 5px 8px; font-size: 12px; }
.menu-label { margin: 0; font-size: 11px; color: var(--muted-3); }
.menu-hint { font-size: 11px; color: var(--muted-3); overflow-wrap: anywhere; }
.menu-outdated { display: flex; flex-direction: column; gap: 2px; padding: 6px 10px 0; margin-top: 2px; border-top: 1px solid var(--border-2); }
.menu-outdated .menu-item { padding-left: 0; }
.st { font-weight: 700; }
.mono { font-family: var(--mono); }
.cron { color: var(--sched); font-weight: 600; }
.expires { color: var(--muted); font-weight: 600; }
.expires.soon { color: var(--warn); }
.shared { color: var(--accent); }
.converted { color: var(--faint); }
.tabs { display: flex; gap: 2px; }
.tabs button { display: inline-flex; align-items: center; justify-content: center; gap: 9px; padding: 0 14px; border: 0; border-radius: 10px; background: none; color: var(--text); font-size: 15px; font-weight: 600; }
.tabs button:hover { background: var(--hover); }
.tabs button.on { background: var(--soft); }
.bar-btn { padding: 0 14px; border-radius: 10px; font-size: 15px; font-weight: 600; white-space: nowrap; }
.session-bar .icon-btn { display: inline-flex; align-items: center; justify-content: center; min-width: 40px; padding: 0; border-color: transparent; background: none; color: var(--text); }
.session-bar .icon-btn:is(:hover, [aria-expanded='true']) { background: var(--soft); }
.session-bar :deep(.menu-btn) { min-width: 40px; min-height: 40px; border-color: transparent; border-radius: 10px; background: none; }
.session-bar :deep(.menu-btn):is(:hover, [aria-expanded='true']) { background: var(--soft); }
/* The words fit from 1100 px on; below that the same action is in ⋯. */
.tabs button { position: relative; }
.tab-mark { display: none; position: absolute; top: 1px; right: 2px; width: 17px; height: 17px; box-sizing: border-box; border: 2px solid var(--on-ask-strong); border-radius: 50%; background: var(--ask-strong); color: var(--on-ask-strong); font: 800 11px/13px var(--ui); text-align: center; }
/* The terminal has the chat's place at every width (#826), so the mark is needed there on a wide screen too. */
.term-wrap[data-shown-view='terminal'] .tab-mark { display: block; }
/* Beside the word, not on it. */
@container session-view (min-width: 900px) { .tabs .tab-mark { top: -4px; right: -4px; } }
/* The dark ring and the sign carry it: the orange alone is 2:1 on the light bar. */
.acct-note { color: var(--accent-2); background: var(--info-surface); border-bottom: 1px solid var(--info-line); }
.readonly { margin-left: 10px; font-size: 12px; }
.readonly-mark { display: none; }
/* The same height as the bar's buttons, so the row lines up and the chip clears 24 px (#654). */
.session-bar :deep(.auto-approve .badge) { min-height: 26px; box-sizing: border-box; }
.status { color: var(--muted-3); font: 11px var(--mono); }
.share-pop { position: absolute; bottom: 100%; right: 16px; margin-bottom: 8px; width: min(560px, calc(100vw - 48px)); max-height: 70vh; overflow-y: auto; background: var(--panel); border: 1px solid var(--border-3); border-radius: var(--radius-lg); box-shadow: 0 16px 48px var(--shadow-lg); z-index: 50; }
.share-head .ghost { min-width: 24px; min-height: 24px; }
.share-head { display: flex; align-items: center; justify-content: space-between; padding: 14px 20px 0; font-family: var(--display); font-weight: 700; color: var(--strong); }
/* The provider panel opens below its trigger, which was the header; from the bar it opens upwards. */
.session-bar :deep(.provider-panel) { inset: auto 12px calc(100% + 8px) auto; }
.asking { display: flex; align-items: center; gap: 8px; padding: 10px 20px; font-weight: 700; color: var(--warn); font-size: 12px; background: var(--warn-surface); border-bottom: 1px solid var(--warn-line); }
.ask-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--warn); flex-shrink: 0; }
.perm { display: flex; align-items: center; gap: 10px; padding: 10px 20px; font-size: 12px; color: var(--warn); background: var(--warn-surface); border-bottom: 1px solid var(--warn-line); flex-wrap: wrap; }
.perm-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.perm-summary { color: var(--muted-3); font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.perm-actions { display: flex; gap: 8px; }
.perm-actions .danger { color: var(--danger-strong); }
/* Pending approvals next to the composer (#579): one row each, the summary cut to a line until
   opened, the warning colour and a left rule so the row reads as "your move" at a glance. */
.approvals { flex: none; display: flex; flex-direction: column; max-height: 40%; overflow-y: auto; border-top: 1px solid var(--warn-line); }
.perm.approval { padding: 6px 16px; gap: 8px; flex-wrap: nowrap; border-left: 3px solid var(--warn); }
.perm.approval .perm-text { flex-direction: row; align-items: baseline; gap: 8px; }
.perm.approval strong { flex: none; white-space: nowrap; }
.perm.approval .perm-summary { flex: 1 1 auto; min-width: 0; padding: 0; border: 0; background: none; text-align: left; font-size: 12px; cursor: pointer; }
.perm.approval .perm-summary:hover { color: var(--text); }
.perm.approval[data-expanded] { align-items: flex-start; }
.perm.approval[data-expanded] .perm-text { flex-direction: column; }
/* A request with its command: the answers keep their place and the command gives way, also where the
   list has reached its height. More than one such request scrolls from one to the next. */
.approvals:has(.detailed) { max-height: 60%; }
.approvals > * { flex: none; }
.approvals > .perm.detailed { flex: 0 1 auto; min-height: min(100%, 190px); display: grid; grid-template: minmax(0, 1fr) / auto minmax(0, 1fr) auto; align-items: start; }
.perm.detailed .ask-dot { margin-top: 5px; }
.perm.approval.detailed .perm-text { min-height: 0; max-height: 100%; }
/* Scrolls inside the row: a call with many values lay under the buttons. */
.perm.detailed .approval-details { align-self: stretch; flex: 0 1 auto; margin: 0; overflow-y: auto; }
.perm.approval[data-expanded] .perm-summary { white-space: pre-wrap; overflow-wrap: anywhere; }
.perm.approval .bar-btn { padding: 4px 10px; }
.allow-all-confirm .perm-summary { cursor: default; white-space: normal; }
.allow-all-confirm .perm-summary.root { color: var(--warn); }
.confirm-actions { display: flex; gap: 8px; }
.confirm-actions .danger { color: var(--warn); border-color: var(--warn); }
.agent-msg { color: var(--accent-2); background: var(--info-surface); border-bottom: 1px solid var(--info-line); }
.msg-dot { background: var(--accent-2); }
.agent-msg.priority { color: var(--accent); background: var(--info-surface-2); border-left: 3px solid var(--accent); border-bottom-color: var(--accent); }
.agent-msg.priority .msg-dot { background: var(--accent); }
.msg-delivery { font-weight: 400; color: var(--muted-3); }
.send-card { color: var(--text); background: var(--panel); border-bottom: 1px solid var(--border-2); align-items: flex-start; }
.send-dot { background: var(--accent); margin-top: 6px; }
.send-form { gap: 8px; }
.send-form textarea { width: 100%; resize: vertical; font: 13px/1.5 var(--mono); }
.send-flags { display: flex; flex-wrap: wrap; gap: 6px 18px; font-size: 12px; color: var(--muted); }
.send-flags label, [data-send-message-close], [data-send-message-submit] { min-height: var(--composer-hit); min-width: var(--composer-hit); }
.send-flags label { display: flex; align-items: center; gap: 6px; margin: 0; }
.send-flags input { width: auto; margin: 0; }
.send-note { margin: 0; white-space: normal; color: var(--muted); }
.bar-btn.on { background: var(--border-2); color: var(--strong); }
.msg-badge { display: inline-block; min-width: 18px; margin-left: 6px; padding: 1px 6px; border-radius: 999px; background: var(--accent); color: var(--on-accent); font-size: 11px; font-weight: 700; line-height: 16px; text-align: center; }
.messages-panel { display: flex; flex-direction: column; border-bottom: 1px solid var(--border-2); background: var(--bg); max-height: 48vh; overflow-y: auto; }
.messages-head { display: flex; align-items: center; gap: 10px; padding: 8px 20px; font-size: 12px; color: var(--strong); border-bottom: 1px solid var(--border-2); background: var(--panel); position: sticky; top: 0; z-index: 1; }
.messages-head .ghost { margin-left: auto; }
.messages-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 10px; padding: 12px 20px 14px; }
.msg-tile { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 10px 12px 10px 14px; background: var(--panel); border: 1px solid var(--border-2); border-left: 3px solid var(--accent-2); border-radius: 12px; font-size: 12px; }
.msg-tile.priority { border-left-color: var(--accent); background: var(--info-surface-2); }
.msg-tile.interrupt { border-left-color: var(--warn); }
.msg-tile-head { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.msg-kind { font: 700 10px/1 var(--display); letter-spacing: .08em; text-transform: uppercase; color: var(--accent-2); white-space: nowrap; }
.msg-kind.priority { color: var(--accent); }
.msg-tile.interrupt .msg-kind { color: var(--warn); }
.msg-from { color: var(--strong); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.msg-time { margin-left: auto; color: var(--muted-2); font-size: 11px; white-space: nowrap; }
.msg-dismiss { padding: 0 2px; line-height: 1; color: var(--muted-2); }
.msg-dismiss:hover { color: var(--strong); }
.msg-tile .msg-body { margin: 0; color: var(--text); font-size: 13px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
.msg-tile .msg-body.clamped { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.msg-tile-foot { display: flex; align-items: center; gap: 10px; min-height: 16px; }
.msg-tile .msg-delivery { color: var(--muted-2); font-size: 11px; }
.msg-expand { margin-left: auto; padding: 0; font-size: 11px; color: var(--accent); }
.messages-empty { padding: 14px 20px; color: var(--muted); font-size: 12px; }
.msg-body { color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.watching { flex: none; margin: 0; padding: 10px 24px 12px; color: var(--muted); font-size: 15px; }
.terminal-stack .said-below { position: absolute; padding: 0; border: 0; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.session-input-state { flex: none; min-width: 0; }
.terminal-stack { position: relative; flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; container: chat / inline-size; }
/* Above an open phone keyboard, waiting messages and their notice can be higher than the whole view.
   Not a height query: the keyboard need not change the viewport. Only while something waits, because
   a scrolling box cuts off the menus that open out of the composer. */
.terminal-stack:has(.composer-queue, .composer-held) { overflow-y: auto; }
.terminal-pane { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--term-bg); }
.terminal-tabs { flex: none; display: flex; align-items: center; gap: 4px; padding: 8px; }
.terminal-tabs > button[data-terminal-tab] { min-height: 40px; padding: 0 14px; border: 0; border-radius: 10px; background: none; color: var(--text); font-size: 15px; font-weight: 600; }
/* Keeps its place, so that nothing moves when the terminal gets the focus. */
.leave-hint { visibility: hidden; white-space: nowrap; }
.leave-hint kbd { font: inherit; font-weight: 600; }
.terminal-pane:has(.xterm-helper-textarea:focus) .leave-hint { visibility: visible; }
/* Without a keyboard a phone has no such key, and little room. */
@media (hover: none) and (pointer: coarse) { .leave-hint:not(.hard-keys) { display: none; } }
.terminal-tabs > button[data-terminal-tab]:hover { background: var(--hover); }
.terminal-tabs > button[aria-pressed='true'] { background: var(--soft); }
.terminal-note { padding-inline: 10px; color: var(--muted); font-size: 15px; }
.drawer-toolbar { display: flex; align-items: center; justify-content: flex-end; gap: 6px; padding: 6px 16px; background: var(--bg); }
@media(max-width: 640px) { .perm-actions { flex-wrap: wrap; } }
/* The app's sidebar is hidden on a phone (App.vue, same breakpoint), so the bar brings back the
   way to it and says which session this is. */
@media (max-width: 760px) {
  .phone-head { display: flex; transition: margin-top .15s, visibility .15s; }
  .bars-hidden .phone-head { margin-top: -48px; visibility: hidden; }
  .bars-hidden :is(.session-bar, .terminal-stack :deep(.message-composer)) { display: none; }
  .head-role { flex: none; padding: 2px 9px; border-radius: 999px; background: var(--panel-2); color: var(--muted); font-size: 13px; }
  .phone-head > .title { flex: 1; }
  .bars-hidden .show-bars { position: absolute; z-index: 3; right: 16px; bottom: calc(16px + env(safe-area-inset-bottom, 0px)); display: grid; place-items: center; width: 52px; height: 52px; padding: 0;
    border: 0; border-radius: 50%; background: var(--accent); color: var(--on-accent); box-shadow: 0 4px 16px var(--shadow-md); }
  .bars-hidden .terminal-stack:has(.stop) .show-bars { bottom: calc(72px + env(safe-area-inset-bottom, 0px)); }
  .bars-hidden .show-bars.worded { grid-auto-flow: column; gap: 6px; width: auto; height: 44px; padding: 0 16px; border-radius: 22px; font-size: 14px; }
  /* A question's sheet has its own field and stands where the composer was; "Later" brings that back. */
  .sheet-open .terminal-stack :deep(.message-composer) { display: none; }
  .sheet-place { display: contents; }
  /* Two worded buttons do not share the middle and the right at 320 px. */
  .terminal-stack:has(> .show-bars.worded) :deep(.jump-latest) { left: 16px; transform: none; }
  /* The button that brings the bars back says it meanwhile. */
  .bars-hidden .watching { display: none; }
  .phone-head > :first-child:not(.nav-toggle) { margin-left: 8px; }
  .approvals { border: 0; border-radius: 20px 20px 0 0; background: var(--ask); }
  .perm.approval { padding: 14px 16px; border: 0; background: none; }
  .perm.approval strong { font-size: 16px; }
  .perm.approval .perm-actions .bar-btn { min-height: 44px; }
  .perm.approval .perm-summary { min-height: 44px; color: inherit; font-size: 14px; }
  .bar-title { display: none; }
  /* The icons alone: four words and the title do not share a phone's row. */
  .tab-text { display: none; }
  /* The ☰ button shows a lost connection in place of the session's mark; the live region stays. A
     share link has no such button and keeps the icon. */
  .bar-title:not(.link) ~ .conn { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
}
/* Half a phone is left while the keyboard is open: the conversation and the composer get it. The
   bars return with the keyboard's own close button; one that holds the focus never goes. */
@media (max-width: 760px) {
/* Typing a secret (#827): its card has its own field, and with the message field and the bars the button under it was off the screen. */
  :global(:root[data-keyboard-open] .term-wrap:has(.secret-requests :focus) :is(.phone-head, .session-bar, .message-composer, .watching)) { display: none; }
  :global(:root[data-keyboard-open] .term-wrap:not([data-shown-view='terminal']):has(.message-composer :focus) :is(.phone-head, .session-bar)) { display: none; }
}
/* A touch screen has no keyboard of its own for these. */
@media (pointer: coarse) { .term-keys { display: flex; } }
/* Touch targets are 44 px (#654) on any touch screen, a tablet too, and are drawn at the composer's
   32 px (#665): drawn at 44 px the bar was the tallest row on a phone. A ::before reaches 6 px above
   and below the drawn control and not past it sideways: the view switch's buttons sit 2 px apart, so every
   control is 44 px wide instead. The rows' padding keeps the reach of the key row, the bar and the
   composer above apart. */
@media (pointer: coarse) {
  .session-bar, .term-keys { --composer-target: 32px; }
  .terminal-tabs { --composer-target: 44px; --composer-hit: 44px; }
  .terminal-tabs > button[data-terminal-tab] { min-height: 44px; }
  /* The popover scrolls, so reserve the full hit area inside each row. */
  .menu-item, .problems :deep(.menu-item), .settings-info :deep(.menu-item) { min-height: var(--composer-hit); }
  .menu-secrets summary { min-height: var(--composer-hit); line-height: var(--composer-hit); }
  .session-bar { padding-top: 7px; }
  .term-keys { padding-block: 7px; padding-inline: 8px; gap: 4px; }
  .tabs button, .bar-btn, .term-key, .session-bar :deep(.menu-btn), .session-bar :deep(.auto-approve .badge), .term-keys :deep(.auto-approve .badge) {
    position: relative; height: auto; min-height: var(--composer-target); min-width: var(--composer-hit); box-sizing: border-box; }
  :is(.tabs button, .bar-btn, .term-key)::before,
  .session-bar :deep(.menu-btn::before), .session-bar :deep(.auto-approve .badge::before), .term-keys :deep(.auto-approve .badge::before) {
    content: ''; position: absolute; inset: calc((var(--composer-target) - var(--composer-hit)) / 2 - 1px) -1px; }
  .session-bar :deep(.auto-approve .badge), .term-keys :deep(.auto-approve .badge) { justify-content: center; }
  /* A composer-less Workspace's chips in the bar (#712) take the bar's touch size too. */
  .session-bar > :deep(.model-switch) .chip { position: relative; min-height: var(--composer-target); min-width: var(--composer-hit); box-sizing: border-box; }
  .session-bar > :deep(.model-switch) .chip::before { content: ''; position: absolute; inset: calc((var(--composer-target) - var(--composer-hit)) / 2 - 1px) -1px; }
  .session-bar > select[data-session-account] {
    --reach-y: calc((var(--composer-hit) - var(--composer-target)) / 2);
    height: var(--composer-hit); border: solid transparent; border-width: var(--reach-y) 2px; margin-block: calc(-1 * var(--reach-y));
    background-clip: padding-box; box-shadow: inset 0 0 0 1px var(--border-2); }
  /* In ⋯ the panel scrolls: the rows reserve the whole touch height, as the menu items do. */
  .menu-controls :deep(:is(.chip, .badge, button, input, select)), .menu-controls > [data-session-account] { min-height: var(--composer-hit); box-sizing: border-box; }
}
/* Allow and Deny are the most consequential taps here: full targets, not the bar's reach. */
@media (pointer: coarse) { .perm .bar-btn { min-height: 44px; } }
@media (max-width: 760px) and (pointer: coarse), (max-width: 520px) {
  .share-pop :deep(:is(button, input:not([type=checkbox]), select)), .share-head .ghost { min-height: 44px; min-width: 44px; }
  .tabs { align-items: stretch; }
}
/* Last in the sheet: these override the bar rules above at equal specificity. */
@container session-view (max-width: 760px) {
  .conn-text { display: none; }
}
@container session-view (max-width: 899px) {
  /* A pane covers the chat here (SessionWorkspace), so the terminal's key row carries auto approve,
     mouse or finger, and the Chat button says when an answer is waiting behind the pane. */
  .term-keys { display: flex; }
  .term-wrap .narrow-only-inline { display: inline-flex; align-items: center; justify-content: center; }
  .tab-mark { display: block; }
  .tab-text { display: none; }
  .tabs button { min-width: 44px; padding: 0; }
}
@container session-view (max-width: 720px) {
  .session-bar { padding-inline: 8px; }
}
/* One approval row cannot hold its question and four buttons in a narrow chat: the buttons take a
   line of their own. By the chat's width, not the view's: beside a pane the row said "The agent
   wants to use" with the tool and the command cut off, next to Allow (#783). */
@container chat (max-width: 760px) {
  .terminal-stack :deep(.workspace-composer) { padding-inline: 12px; }
  .perm.approval { flex-wrap: wrap; }
  .perm.approval .perm-text { flex: 1 1 calc(100% - 24px); flex-wrap: wrap; }
  .perm.approval strong { white-space: normal; overflow-wrap: anywhere; }
  .approvals > .perm.detailed { grid-template: minmax(0, 1fr) auto / auto minmax(0, 1fr); }
  .perm.approval.detailed .perm-text { flex-wrap: nowrap; }
  .perm.detailed .perm-actions { grid-column: 1 / -1; }
  .perm.approval :is(.perm-actions, .confirm-actions) { flex-wrap: wrap; }
}
@container chat (max-width: 420px) {
  /* Four answers in one row on a phone, as before. */
  .perm.approval .perm-actions { gap: 5px; }
  .perm.approval .perm-actions .bar-btn { padding-inline: 9px; font-size: 13px; }
}
/* Pause, Resume and Share go into the menu here; with them the owner's bar fits a 390 px phone in
   one row. Anything that still does not fit wraps instead of scrolling the page sideways, and the
   title, sized from zero, is what gives way. */
@container session-view (max-width: 520px) {
  .wide-only { display: none; }
  .menu-item.narrow-only { display: flex; }
  .session-bar { flex-wrap: wrap; row-gap: 6px; column-gap: 0; }
  .bar-title { flex: 1 1 0; min-width: 20%; }
  .tabs { gap: 0; }
  /* A lock instead of the words: with them the bar took a second row for a Viewer on a phone. */
  .readonly { margin: 0; padding: 0 5px; border: 0; background: none; }
  .readonly-mark { display: block; }
  .readonly-text { display: none; }
  /* Auto approve and Attach move from the bar into the terminal's key row, which keeps the bar in
     one row (council S2). */
  .term-keys { display: flex; }
  .term-wrap .narrow-only-inline { display: inline-flex; align-items: center; justify-content: center; }
  .term-wrap .wide-only { display: none; }
  .term-keys :deep(.auto-approve .text) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .term-keys :deep(.auto-approve .short) { display: inline; }
}
/* Five views, ⚠ and ⋯ are 308 px; the usual padding pushed ⋯ into a second row at 320 px. */
@container session-view (max-width: 340px) {
  .session-bar { padding-inline: 4px; }
  /* Six 44 px targets: with the usual gaps the last one, Auto, was cut off. */
  .term-keys { padding-inline: 4px; gap: 2px; }
  .term-key { padding-inline: 2px; }
}
/* With the sidebar visible the title costs no space. Keep the action icons in the
   bar even when the terminal tools already need their own row. */
@media (width > 760px) {
  @container session-view (480px <= width <= 520px) {
    .session-bar .bar-btn.wide-only { display: inline-flex; align-items: center; justify-content: center; }
    .menu-item.narrow-only { display: none; }
    .session-bar .bar-gap { display: block; }
  }
}
/* Wide enough to say which session the bar acts on and in what state, sidebar or not (council S1). */
@container session-view (min-width: 1100px) {
  .bar-status { display: inline; }
}
/* News without a problem: not in the colour of a warning. */
.perm.calm { color: var(--text); background: var(--panel-2); border-bottom-color: var(--border-2); }
.perm.calm .ask-dot { background: var(--muted-3); }
/* Advice, not a command to recognise: cut after a few words it says nothing. */
.perm-summary.whole { white-space: normal; overflow: visible; }
</style>
