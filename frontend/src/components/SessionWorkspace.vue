<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  api,
  getSharedFileCapabilities,
  getSharedFilePresentation,
  listSharedSessionFiles,
  sessionEventsUrl,
  sharedSessionEventsUrl
} from '../api.js'
import { auth } from '../auth.js'
import { newestFirst } from '../lib/files.js'
import { openSessionEvents } from '../lib/live.js'
import DownloadButton from './DownloadButton.vue'
import BrowserUploadSites from './BrowserUploadSites.vue'
import BrowserUploadCard from './BrowserUploadCard.vue'
import { provideFileDeletions } from '../lib/file-deletions.js'
import { provideDownloads } from '../lib/browser-downloads.js'
import BrowserPane from './BrowserPane.vue'
import FilesPane from './FilesPane.vue'
import WorkspaceDiffPane from './workspace/WorkspaceDiffPane.vue'

const props = defineProps({
  session: { type: Object, required: true },
  canWrite: { type: Boolean, default: false },
  sharedToken: { type: String, default: null },
  // What the session opens with: 'chat', or 'terminal' for people who prefer the agent's console.
  initialView: { type: String, default: 'chat' },
  // A turn runs, so the browser pane can offer to stop it.
  working: { type: Boolean, default: false }
})
const emit = defineEmits(['view-change', 'stop'])
const inProject = computed(() => !!props.session.projectId)

const wantedPercent = ref(50)
const browserRunning = computed(() => (props.session?.browser?.phase || 'Stopped') !== 'Stopped')
// The one pane open beside the chat, the terminal in its place, or 'chat' for none (#783): the session bar is the only switch.
// The layout around it never changes shape. It used to be two templates, and opening the first pane
// rebuilt the slot, which closed and reopened the live terminal connection.
const firstView = () => props.initialView === 'chat' && browserRunning.value ? 'browser' : props.initialView
const view = ref(firstView())
const shown = name => view.value === name
// Leaving the browser is local to this view and keeps the lease: stopping it would end the agent's
// page mid-task, and the agent is the one that asked for it. Mounted is not the same as shown, so
// that a look at Files does not drop the browser's connection.
const browserOpened = ref(browserRunning.value)
// Keep the window owner mounted when its column collapses; unmounting closes the pop-out.
const browserPane = ref(null)
const browserPoppedOut = ref(false)
// A phone only: the picture above the chat, or over it.
const browserCovers = ref(false)
watch(browserRunning, () => { browserCovers.value = false })
// Asking for the browser back shows it, whatever is open; a window closed on the way does not take a
// pane away from the person.
function onPopoutChange(value, asked) {
  browserPoppedOut.value = value
  if (value) { if (shown('browser')) view.value = 'chat' }
  else if (browserRunning.value && (asked || shown('chat'))) view.value = 'browser'
}
const browserMounted = computed(() => browserRunning.value && browserOpened.value)
const PANE_NAMES = { browser: 'Browser', files: 'Files', changes: 'Changes', terminal: 'Terminal' }
let dragging = false
// No choice yet lets the first presentation introduce Files. A viewer's close must
// survive both later presentations and the replay of the current one on remount.
let filesChoice
function filesKey() {
  const viewer = props.sharedToken ? 'link' : 'user:' + auth.user
  return 'files-pane:' + JSON.stringify([viewer, props.session.id])
}
function rememberFiles(choice) {
  filesChoice = choice
  try { localStorage.setItem(filesKey(), choice) } catch { /* keep the in-memory choice */ }
}
// Mounted: an upload keeps running while the person looks at another pane.
const filesOpened = ref(false)
const files = ref([])
const fileUsage = ref(null)
const deletions = provideFileDeletions(props)
let lastDeletionRead = 0
const selectedId = ref(null)
const fileCapabilities = ref({})
const presentation = ref(null)
let presentationRevision = -1
let presentationTimer
let loadGeneration = 0
let eventStream
// The poll is the fallback now, not the mechanism. While the socket is up it only has to catch
// an event the backend never managed to send — a replica restarting mid-notification, say — so
// it runs two orders of magnitude slower than it used to.
const LIVE_FALLBACK_POLL_MS = 30_000
const liveConnected = ref(false)
const selectedFile = computed(() => files.value.find(file => file.id === selectedId.value) || null)
const isPresented = computed(() => Boolean(selectedId.value && presentation.value?.fileId === selectedId.value))

function capabilitiesRequest() {
  return props.sharedToken ? getSharedFileCapabilities(props.sharedToken) : api.sessionFileCapabilities(props.session.id)
}
function listRequest() {
  return props.sharedToken ? listSharedSessionFiles(props.sharedToken, true) : api.listSessionFiles(props.session.id, true)
}
function presentationRequest() {
  return props.sharedToken ? getSharedFilePresentation(props.sharedToken) : api.getFilePresentation(props.session.id)
}
async function refreshFiles(generation = loadGeneration) {
  try {
    const listed = await listRequest()
    if (generation !== loadGeneration) return
    // Older hubs ignore includeUsage and still return the array.
    const ready = Array.isArray(listed) ? listed : listed?.files
    files.value = Array.isArray(ready) ? newestFirst(ready) : []
    fileUsage.value = listed?.limit > 0 ? { count: listed.count, limit: listed.limit } : null
  } catch {
    // Keep the last listing. Emptying it dropped the selected file, so the preview fell back
    // to "Select a file" and the next successful read handed the same file back as a new
    // selection — refetched and reframed. Every refresh that failed (a backend rollout, a proxy
    // hiccup, a reconnect storm on the event socket) became a visible preview reload. A
    // session switch clears the list on its own, so stale entries cannot cross sessions, and a
    // revoked share is handled where the session itself is fetched.
  }
}
async function refreshPresentation(generation = loadGeneration) {
  try {
    const previouslyPresented = presentation.value?.fileId
    const next = await presentationRequest()
    if (generation !== loadGeneration || !next || !Number.isFinite(next.revision) || next.revision <= presentationRevision) return
    presentationRevision = next.revision
    presentation.value = next
    if (next.fileId && filesChoice !== 'closed') {
      if (!files.value.some(file => file.id === next.fileId)) await refreshFiles(generation)
      if (generation !== loadGeneration || filesChoice === 'closed' || presentation.value?.revision !== next.revision) return
      selectedId.value = next.fileId
      filesOpened.value = true
      view.value = 'files'
    } else if (previouslyPresented && selectedId.value === previouslyPresented) {
      selectedId.value = null
      if (filesChoice !== 'open') leaveFiles()
    }
  } catch { /* presentation is optional */ }
}
function pollDelay() {
  if (liveConnected.value) return LIVE_FALLBACK_POLL_MS
  const configured = Number(fileCapabilities.value?.limits?.presentationPollMilliseconds)
  return Math.max(500, configured || 1500)
}
function schedulePresentationPoll(generation) {
  clearTimeout(presentationTimer)
  presentationTimer = setTimeout(async () => {
    if (generation !== loadGeneration) return
    if (Date.now() - lastDeletionRead >= LIVE_FALLBACK_POLL_MS) {
      lastDeletionRead = Date.now()
      void deletions.refresh()
    }
    if (filesOpened.value) await refreshFiles(generation)
    await refreshPresentation(generation)
    if (generation === loadGeneration) schedulePresentationPoll(generation)
  }, pollDelay())
}
async function onSessionEvent(generation) {
  if (generation !== loadGeneration) return
  if (filesOpened.value) await refreshFiles(generation)
  await refreshPresentation(generation)
}
function openEventStream(generation) {
  eventStream?.close()
  eventStream = openSessionEvents(
    () => props.sharedToken ? sharedSessionEventsUrl(props.sharedToken) : sessionEventsUrl(props.session.id),
    kind => {
      if (generation === loadGeneration && kind === 'files') void deletions.refresh()
      void onSessionEvent(generation)
    },
    connected => {
      if (generation !== loadGeneration) return
      liveConnected.value = connected
      // The poll's cadence depends on this flag, and a timer already waiting out the slow
      // fallback would keep the pane stale for half a minute after the socket dropped.
      schedulePresentationPoll(generation)
    })
}
async function initializeFiles() {
  try { filesChoice = localStorage.getItem(filesKey()) } catch { filesChoice = null }
  filesOpened.value = filesChoice === 'open'
  // The terminal a person prefers wins over Files; a running browser is what the agent works in now.
  if (props.initialView === 'chat' && filesOpened.value) view.value = 'files'
  const generation = ++loadGeneration
  deletions.reset()
  lastDeletionRead = Date.now()
  void deletions.refresh()
  clearTimeout(presentationTimer)
  eventStream?.close()
  eventStream = undefined
  liveConnected.value = false
  try { fileCapabilities.value = await capabilitiesRequest() } catch { fileCapabilities.value = {} }
  if (generation !== loadGeneration) return
  await Promise.all([refreshFiles(generation), refreshPresentation(generation)])
  if (generation !== loadGeneration) return
  openEventStream(generation)
  schedulePresentationPoll(generation)
}
function selectFile(id) { selectedId.value = id; filesOpened.value = true; view.value = 'files' }
// The pane stays open on the list: closing it as well would make the delete look like a crash.
// The row goes at once rather than at the next listing, and the presentation is re-read because
// the backend dismissed it if this was the file being presented.
async function onFileDeleted(id) {
  const removed = new Set(Array.isArray(id) ? id : [id])
  files.value = files.value.filter(file => !removed.has(file.id))
  if (removed.has(selectedId.value)) selectedId.value = null
  await Promise.all([refreshFiles(), refreshPresentation()])
}
function closeFiles() {
  rememberFiles('closed')
  leaveFiles()
}
function leaveFiles() {
  filesOpened.value = false
  selectedId.value = null
  if (shown('files')) view.value = 'chat'
}
async function dismissPresentation() {
  if (!props.canWrite || props.sharedToken) return
  try {
    const next = await api.setFilePresentation(props.session.id, null)
    if (next) { presentation.value = next; presentationRevision = Math.max(presentationRevision, next.revision || 0) }
    closeFiles()
  } catch { /* keep the current presentation visible */ }
}
function closeBrowser() {
  // A popped-out window belongs to this pane; only its own close or Bring back ends it.
  if (!browserPoppedOut.value) browserOpened.value = false
  if (shown('browser')) view.value = 'chat'
}
function openBrowser() {
  if (!browserRunning.value) return
  if (browserPoppedOut.value) { browserPane.value?.bringBack(); return }
  browserOpened.value = true
  view.value = 'browser'
}
// Chat closes whatever is open, and says so for each: a Files pane closed here must stay closed
// when the agent presents its next file.
function show(name) {
  if (name === 'files') return openFiles()
  if (name === 'browser') return openBrowser()
  if (name !== 'chat') { view.value = name; return }
  if (filesOpened.value) closeFiles()
  // Nothing beside the chat: a browser picture nobody sees need not keep streaming.
  closeBrowser()
  view.value = 'chat'
}
// Escape closes the pane only from its own chrome. While the remote browser's canvas or a terminal
// has focus, the key belongs to the page the agent is driving or the program running there.
function onPaneKey(event) {
  if (event.key !== 'Escape' || event.defaultPrevented) return
  if (event.target?.closest?.('[data-browser-canvas], .xterm')) return
  event.preventDefault()
  show('chat')
}
const { error: downloadError, uploads, sites, refresh: refreshTransfers } = provideDownloads(props, id => {
  selectedId.value = id
  browserCovers.value = false
  void openFiles()
})
const waitingUpload = computed(() => uploads.value.find(row => row.state === 'pending'))
async function openFiles() {
  rememberFiles('open')
  filesOpened.value = true
  view.value = 'files'
  const generation = loadGeneration
  await refreshFiles(generation)
  if (generation !== loadGeneration || !filesOpened.value || selectedId.value) return
  selectedId.value = files.value.find(file => file.id === presentation.value?.fileId)?.id ?? files.value[0]?.id ?? null
}
watch(view, value => emit('view-change', value), { immediate: true })
defineExpose({ view, show, popOutBrowser: position => browserPane.value?.popOut(position) })

// The chat keeps 480 px (the CSS below does the same when the window shrinks), so the separator
// does not report a width the pane cannot have.
const CHAT_MIN_PX = 480
const split = ref(null)
const splitWidth = ref(0)
const maxPercent = computed(() => splitWidth.value ? Math.max(25, Math.min(75, 100 * (splitWidth.value - CHAT_MIN_PX - 12) / splitWidth.value)) : 75)
const clamp = value => Math.max(25, Math.min(maxPercent.value, value))
// What is on screen, which every step starts from: from a wanted 75 in a window with room for 45 the
// first presses of the left arrow did nothing. The wish is kept for when the window grows again.
const splitPercent = computed(() => clamp(wantedPercent.value))
let splitObserver
onMounted(() => {
  splitWidth.value = split.value?.clientWidth || 0
  if (typeof ResizeObserver !== 'undefined') { splitObserver = new ResizeObserver(() => { splitWidth.value = split.value?.clientWidth || 0 }); splitObserver.observe(split.value) }
})
onBeforeUnmount(() => splitObserver?.disconnect())
function resizeBy(delta) { wantedPercent.value = clamp(splitPercent.value + delta) }
function onSeparatorKey(event) {
  if (event.key === 'ArrowLeft') { event.preventDefault(); resizeBy(-5) }
  if (event.key === 'ArrowRight') { event.preventDefault(); resizeBy(5) }
  if (event.key === 'Home') { event.preventDefault(); wantedPercent.value = 25 }
  if (event.key === 'End') { event.preventDefault(); wantedPercent.value = maxPercent.value }
}
function onPointerMove(event) {
  if (!dragging) return
  const workspace = event.currentTarget?.document?.querySelector?.('[data-session-split]') || document.querySelector('[data-session-split]')
  const bounds = workspace?.getBoundingClientRect()
  if (bounds?.width) wantedPercent.value = clamp(((event.clientX - bounds.left) / bounds.width) * 100)
}
function stopDragging() {
  dragging = false
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', stopDragging)
}
function startDragging(event) {
  event.preventDefault()
  dragging = true
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', stopDragging)
}
onMounted(initializeFiles)
watch(() => props.session.id, () => {
  view.value = firstView(); files.value = []; fileUsage.value = null; selectedId.value = null; filesOpened.value = false; browserOpened.value = browserRunning.value
  presentation.value = null; presentationRevision = -1; void initializeFiles()
})
// A browser that starts is a new lease the agent wants seen, so an earlier "hide" does not carry
// over. It does not take the place of a pane the person is looking at.
watch(browserRunning, running => {
  browserOpened.value = running
  if (running) { if (shown('chat')) view.value = 'browser' }
  else if (shown('browser')) view.value = 'chat'
})
onBeforeUnmount(() => {
  stopDragging()
  loadGeneration += 1
  clearTimeout(presentationTimer)
  eventStream?.close()
  eventStream = undefined
})
</script>

<template>
  <div class="workspace-shell">
    <BrowserUploadCard v-if="waitingUpload" :key="waitingUpload.id" :request="waitingUpload" @done="refreshTransfers" />
    <BrowserUploadSites v-if="sites.length" :key="session.id" :sites="sites" @removed="refreshTransfers" />
    <div v-if="browserPoppedOut" class="browser-return" role="status">
      Browser in separate window · <button type="button" @click="browserPane?.bringBack()">Bring back</button>
      <DownloadButton v-if="canWrite && !sharedToken" />
      <div v-if="downloadError">{{ downloadError }}</div>
    </div>
    <div ref="split" data-session-split class="session-split" :data-pane="view" :class="{ covered: browserCovers }" :style="{ '--browser-width': `${splitPercent}%` }">
      <section v-show="view !== 'chat'" class="companion-side" tabindex="-1" :aria-label="PANE_NAMES[view]" data-session-pane @keydown="onPaneKey">
        <div class="companion-body">
          <FilesPane v-if="filesOpened" v-show="view === 'files'" :session-id="session.id" :files="files" :selected-id="selectedId"
            :usage="fileUsage" :capabilities="fileCapabilities" :can-write="canWrite && !sharedToken" :shared-token="sharedToken"
            :presented="isPresented" :presented-id="presentation?.fileId || null" :in-project="inProject"
            @select="selectFile" @dismiss="dismissPresentation"
            @uploaded="refreshFiles()" @deleted="onFileDeleted" />
          <!-- Mounted only while shown: it polls the pod. -->
          <WorkspaceDiffPane v-if="view === 'changes'" :session-id="session.id" :shared-token="sharedToken" active />
          <BrowserPane ref="browserPane" v-if="browserMounted" v-show="view === 'browser'" :working="working" @stop="emit('stop')" @popout-change="onPopoutChange" :covers="browserCovers" @cover="browserCovers = $event"
            :session="session" :can-write="canWrite" :shared-token="sharedToken" />
          <!-- Always mounted: the agent's terminal carries the chat's messages, too. -->
          <div v-show="view === 'terminal'" class="terminal-companion"><slot name="terminal" /></div>
        </div>
      </section>
      <div v-show="view !== 'chat'" class="split-seam" role="separator" tabindex="0" aria-label="Pane width" aria-orientation="vertical" aria-valuemin="25" :aria-valuemax="Math.round(maxPercent)" :aria-valuenow="Math.round(splitPercent)" @keydown="onSeparatorKey" @pointerdown="startDragging"><span></span></div>
      <div class="chat-side" :class="{ beside: view !== 'chat' }"><slot /></div>
    </div>
  </div>
</template>

<style scoped>
.browser-return { padding: 4px 12px; font-size: 14px; color: var(--muted); }
.browser-return button { font-size: 14px; }
@media (pointer: coarse), (max-width: 760px) { .browser-return button { min-height: 44px; } }
.workspace-shell { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.session-split { flex: 1; display: flex; min-width: 0; min-height: 0; }
.companion-side { flex: 0 1 var(--browser-width); display: flex; box-sizing: border-box; padding: 12px 0 12px 12px; min-width: 0; min-height: 0; }
/* A size container, so the Files pane can lay out for the column it gets (the split goes down to
   25 %) rather than for the window. A grid needs minmax(0, 1fr): an implicit column takes its
   content's width, and a wide preview painted over the conversation (#420). */
.companion-body { flex: 1; display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); min-width: 0; min-height: 0; overflow: hidden; border-radius: 18px; background: var(--panel-2); container-type: inline-size; }
.terminal-companion { display: flex; min-width: 0; min-height: 0; }
/* Opaque, so nothing painted beside the column can show through the conversation. */
.chat-side { flex: 1 1 0; display: flex; min-width: 0; min-height: 0; background: var(--bg); }
/* Measured: at 420 px an approval's buttons took a second row and the composer cut the model's name. */
.chat-side.beside { min-width: 480px; }
.split-seam { position: relative; flex: 0 0 12px; cursor: col-resize; outline: none; touch-action: none; }
.companion-side:focus { outline: none; }
.companion-side:focus-visible .companion-body { box-shadow: 0 0 0 2px var(--accent); }
/* 12 px drawn between the two, 24 px to hit. */
.split-seam::before { content: ''; position: absolute; z-index: 2; inset: 0 -6px; }
.split-seam span { position: absolute; inset: 50% 4px auto; height: 42px; transform: translateY(-50%); border-radius: 6px; background: var(--border); transition: background .15s, box-shadow .15s; }
.split-seam:hover span, .split-seam:focus-visible span { background: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 13%, transparent); }
/* The terminal is the conversation in another form, so it takes the chat's place at every width (#826):
   beside each other both showed the same turn, each at half the width. */
.session-split[data-pane='terminal'] .companion-side { flex-basis: 100%; padding: 0; }
.session-split[data-pane='terminal'] .companion-body { border-radius: 0; }
.session-split[data-pane='terminal'] :is(.split-seam, .chat-side) { display: none; }
/* Without room for 480 px of chat and about as much pane, one thing at a time; the bar switches. By
   the session view's width (TerminalView's container): at 1024 px the open sidebar leaves 760. */
@container session-view (max-width: 899px) {
  .companion-side { flex-basis: 100%; padding: 0; }
  .companion-body { border-radius: 0; }
  .split-seam, .chat-side.beside { display: none; }
}
/* A phone shows the browser's picture as wide as the screen, whatever height it gets, so covering the
   chat with it left most of the pane empty. It stands above the chat in the picture's own shape. */
@media (max-width: 640px) {
  .session-split[data-pane='browser']:not(.covered) { flex-direction: column; }
  .session-split[data-pane='browser']:not(.covered) .companion-side { flex: 0 0 auto; height: min(calc(62.5vw + 52px), 50%); }
  .session-split[data-pane='browser']:not(.covered) .chat-side.beside { display: flex; min-width: 0; }
  :global(:root[data-keyboard-open] .session-split[data-pane='browser']:has(.chat-side :focus) .companion-side) { display: none; }
}
</style>
