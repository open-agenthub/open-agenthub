<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  browserUrl, copyBrowserClipboard, copySharedBrowserClipboard, pasteBrowserClipboard,
  pasteSharedBrowserClipboard, resizeBrowserViewport, sharedBrowserUrl
} from '../api.js'
import DownloadButton from './DownloadButton.vue'
import { useDownloads } from '../lib/browser-downloads.js'
import BrowserDialog from './BrowserDialog.vue'
import { openBrowserPopout } from '../lib/browser-popout.js'
import { attachBrowserClipboard } from '../lib/browser-clipboard.js'
import { watchResume } from '../lib/reconnect.js'

const props = defineProps({
  session: { type: Object, required: true },
  canWrite: { type: Boolean, default: false },
  sharedToken: { type: String, default: null },
  standalone: { type: Boolean, default: false },
  // A turn runs: the person can stop the agent before using the browser themselves.
  working: { type: Boolean, default: false },
  // On a phone the picture stands above the chat, or covers it (SessionWorkspace).
  covers: { type: Boolean, default: false }
})
const emit = defineEmits(['popout-change', 'stop', 'cover'])
const downloads = useDownloads()
const canSave = computed(() => downloads && props.canWrite && !props.sharedToken && !poppedOut.value
  && phase.value === 'Running' && connectionState.value === 'connected')
watch(() => downloads?.error.value, message => { if (message) showClipboardNotice(message) })
watch(() => downloads?.items.value[0]?.transferId, () => {
  const row = downloads?.items.value[0]
  if (row?.state === 'missed' && Date.now() - Date.parse(row.createdAt) < 10000 && props.canWrite)
    showClipboardNotice('This download was not saved. Press Save next download first.')
})
const host = ref(null)
const poppedOut = ref(false)
let popout
function bringBack() { popout?.close() }
defineExpose({ popOut, bringBack })
function popOut(position) {
  if (poppedOut.value) return
  popout = openBrowserPopout(() => ({
    session: { id: props.session.id, title: props.session.title, browser: { ...props.session.browser } },
    canWrite: props.canWrite, sharedToken: props.sharedToken
  }), asked => {
    poppedOut.value = false
    // asked: Bring back was pressed. Otherwise the window was just closed.
    emit('popout-change', false, asked)
    syncConnection()
  }, position)
  if (!popout) { showClipboardNotice('Allow pop-ups to open the browser in another window.'); return }
  poppedOut.value = true
  emit('popout-change', true)
  clearViewportTimer()
  closeRfb()
}
watch(() => [props.session, props.canWrite, props.sharedToken], () => popout?.update(), { deep: true })
const connectionState = ref('waiting')
const clipboardNotice = ref('')
const MIN_VIEWPORT = { width: 480, height: 320 }
const MAX_VIEWPORT = { width: 2560, height: 1600 }
const RESIZE_DELAY = 250
const NOTICE_DURATION = 4000
let rfb
let reconnectTimer
let reconnectAttempt = 0
let generation = 0
let disposed = false
let resizeObserver
let resizeTimer
let latestViewport
let lastSubmittedViewport
let inFlightViewport
let clipboard
let noticeTimer
let stopResumeWatch

const phase = computed(() => props.session?.browser?.phase || 'Stopped')
const statusLabel = computed(() => {
  if (phase.value === 'Pending') return 'Preparing browser…'
  if (phase.value === 'Stopping') return 'Browser is stopping…'
  if (phase.value === 'Failed') return 'Browser could not be displayed.'
  if (connectionState.value === 'connected') return props.canWrite ? 'Live · shared control' : 'Live · view only'
  if (connectionState.value === 'reconnecting') return 'Reconnecting…'
  if (connectionState.value === 'failed') return 'Browser connection unavailable.'
  return 'Connecting browser…'
})

function viewportKey(viewport) {
  return `${viewport.sessionId}:${viewport.width}x${viewport.height}`
}
function validViewport(viewport) {
  return viewport.width >= MIN_VIEWPORT.width &&
    viewport.height >= MIN_VIEWPORT.height &&
    viewport.width <= MAX_VIEWPORT.width &&
    viewport.height <= MAX_VIEWPORT.height
}
function mayResizeViewport() {
  return !disposed && !poppedOut.value && phase.value === 'Running' && props.canWrite && !props.sharedToken
}
function clearViewportTimer() {
  if (resizeTimer) clearTimeout(resizeTimer)
  resizeTimer = undefined
}
function queueViewportResize() {
  const element = host.value
  if (!element) return
  latestViewport = {
    sessionId: props.session.id,
    width: Math.round(element.clientWidth),
    height: Math.round(element.clientHeight)
  }
  clearViewportTimer()
  if (!mayResizeViewport() || !validViewport(latestViewport)) return
  const key = viewportKey(latestViewport)
  if (key === lastSubmittedViewport || key === inFlightViewport) return

  resizeTimer = setTimeout(async () => {
    resizeTimer = undefined
    const viewport = latestViewport
    if (!viewport || !mayResizeViewport() || !validViewport(viewport) ||
        viewport.sessionId !== props.session.id) return
    const currentKey = viewportKey(viewport)
    if (currentKey === lastSubmittedViewport || currentKey === inFlightViewport) return
    inFlightViewport = currentKey
    try {
      await resizeBrowserViewport(viewport.sessionId, viewport.width, viewport.height)
      lastSubmittedViewport = currentKey
    } catch {
      // A later ResizeObserver event retries without disturbing the VNC session.
    } finally {
      if (inFlightViewport === currentKey) inFlightViewport = undefined
    }
  }, RESIZE_DELAY)
}

// Only a viewer who may control the browser gets its clipboard, and only while the picture is
// live: the backend refuses everyone else as well, this just keeps their shortcuts untouched.
function clipboardEnabled() {
  return !disposed && props.canWrite && phase.value === 'Running' && connectionState.value === 'connected'
}
function showClipboardNotice(message) {
  clipboardNotice.value = message
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { clipboardNotice.value = '' }, NOTICE_DURATION)
}
function pasteRemote(text) {
  return props.sharedToken
    ? pasteSharedBrowserClipboard(props.sharedToken, text)
    : pasteBrowserClipboard(props.session.id, text)
}
function copyRemote(cut) {
  return props.sharedToken
    ? copySharedBrowserClipboard(props.sharedToken, cut)
    : copyBrowserClipboard(props.session.id, cut)
}

// The X display can have NumLock off even when the viewer produces digits. Send
// printable keypad keys as ordinary character keysyms before noVNC maps them to
// physical keypad keys. A complete press per repeat cannot stick on focus loss.
function keypad(event) {
  if (!rfb || !props.canWrite || connectionState.value !== 'connected') return
  if (event.location !== 3 && !event.code?.startsWith('Numpad')) return
  if (!/^[0-9+*/.,=-]$/.test(event.key) || event.ctrlKey || event.altKey || event.metaKey) return
  event.preventDefault()
  event.stopPropagation()
  rfb.sendKey(event.key.charCodeAt(0))
}

function clearReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = undefined
}
function closeRfb() {
  generation += 1
  clearReconnect()
  const current = rfb
  rfb = undefined
  current?.disconnect()
}
function scheduleReconnect(currentGeneration) {
  if (disposed || poppedOut.value || phase.value !== 'Running' || currentGeneration !== generation) return
  connectionState.value = 'reconnecting'
  const delay = Math.min(10_000, 750 * (2 ** reconnectAttempt++))
  reconnectTimer = setTimeout(connect, delay)
}
async function connect() {
  if (disposed || poppedOut.value || phase.value !== 'Running' || !host.value) return
  clearReconnect()
  const currentGeneration = ++generation
  const sessionId = props.session.id
  const isStale = () => disposed || currentGeneration !== generation || sessionId !== props.session.id
  try {
    const url = props.sharedToken ? sharedBrowserUrl(props.sharedToken) : await browserUrl(sessionId)
    if (isStale()) return
    const { default: RFB } = await import('@novnc/novnc')
    if (isStale()) return
    const connection = new RFB(host.value, url)
    rfb = connection
    connection.scaleViewport = true
    connection.resizeSession = false
    connection.viewOnly = !props.canWrite
    connection.addEventListener('connect', () => {
      if (rfb !== connection) return
      reconnectAttempt = 0
      connectionState.value = 'connected'
      queueViewportResize()
    })
    connection.addEventListener('disconnect', () => {
      if (rfb !== connection) return
      rfb = undefined
      // A replica can close the socket cleanly during an update. Local closes
      // already clear rfb, so only a remote close reaches this point.
      scheduleReconnect(currentGeneration)
    })
    connection.addEventListener('securityfailure', () => {
      if (rfb === connection) connectionState.value = 'failed'
    })
  } catch {
    scheduleReconnect(currentGeneration)
  }
}
// The tab is back, or the network is (lib/reconnect.js). Waiting out a backoff of up to ten
// seconds — throttled further while the tab was hidden — left the picture on "Reconnecting…"
// long after the network was there again; and a VNC stream that looks connected after the
// network went away shows a frozen picture, so a stale one is replaced.
function onResume({ stale }) {
  if (disposed || poppedOut.value || phase.value !== 'Running') return
  if (connectionState.value === 'connected' && !stale) return
  // An attempt in flight is kept unless the event says it started on a network that is gone.
  if (!stale && rfb && !reconnectTimer) return
  closeRfb()
  reconnectAttempt = 0
  void connect()
}
function syncConnection() {
  clearViewportTimer()
  latestViewport = undefined
  lastSubmittedViewport = undefined
  inFlightViewport = undefined
  closeRfb()
  reconnectAttempt = 0
  connectionState.value = 'waiting'
  if (phase.value === 'Running') void connect()
}

onMounted(() => {
  resizeObserver = new ResizeObserver(queueViewportResize)
  resizeObserver.observe(host.value)
  clipboard = attachBrowserClipboard(host.value, {
    paste: pasteRemote,
    copy: copyRemote,
    enabled: clipboardEnabled,
    notify: showClipboardNotice
  })
  syncConnection()
  stopResumeWatch = watchResume(onResume)
})
watch([
  () => props.session.id,
  phase,
  () => props.sharedToken
], syncConnection)
watch(() => props.canWrite, canWrite => {
  if (rfb) rfb.viewOnly = !canWrite
  if (canWrite) queueViewportResize()
  else clearViewportTimer()
})
onBeforeUnmount(() => {
  disposed = true
  stopResumeWatch?.()
  popout?.close()
  clearViewportTimer()
  resizeObserver?.disconnect()
  clipboard?.dispose()
  if (noticeTimer) clearTimeout(noticeTimer)
  closeRfb()
})
</script>

<template>
  <section data-browser-pane class="browser-pane" :class="[`is-${phase.toLowerCase()}`, { standalone }]" :aria-label="statusLabel">
    <div v-if="!standalone" class="browser-strip">
      <!-- Nobody holds the browser alone: there is no lock, so the bar does not claim one (#783). -->
      <span class="browser-mark"><span class="long">{{ canWrite ? 'You and the agent share this browser' : 'You watch the agent’s browser' }}</span><span class="short">{{ canWrite ? 'Shared' : 'The agent’s browser' }}<span v-if="canWrite" class="with-agent"> with the agent</span></span></span>
      <span v-if="clipboardNotice" class="browser-state is-notice" role="status">{{ clipboardNotice }}</span>
      <span v-else-if="connectionState !== 'connected' || phase !== 'Running'" class="browser-state">{{ statusLabel }}</span>
      <span class="strip-gap"></span>
      <button v-if="canWrite && working && !standalone && !poppedOut" type="button" data-browser-stop aria-label="Stop the agent" title="Stop the agent — ends its current turn" @click="emit('stop')">Stop<span class="long">&nbsp;the agent</span></button>
      <button v-if="!standalone && !poppedOut" type="button" class="cover" data-browser-cover @click="emit('cover', !covers)">{{ covers ? 'Show chat' : 'Full screen' }}</button>
      <button v-if="!standalone && !poppedOut" type="button" class="pop-out" @click="popOut()">Pop out</button>
      <DownloadButton v-if="canSave" />
    </div>
    <span v-if="standalone && clipboardNotice" class="browser-notice" role="status">{{ clipboardNotice }}</span>
    <div v-show="!poppedOut" ref="host" class="browser-canvas" data-browser-canvas @keydown.capture="keypad"></div>
    <BrowserDialog v-if="canWrite && !poppedOut && phase === 'Running' && connectionState === 'connected'"
      :key="session.id" :session-id="session.id" :shared-token="sharedToken" />
    <div v-if="poppedOut" class="browser-overlay">
      <strong>Browser is open in another window.</strong>
      <button type="button" @click="bringBack">Bring back</button>
    </div>
    <div v-else-if="phase !== 'Running' || connectionState !== 'connected'" class="browser-overlay" aria-live="polite">
      <span v-if="connectionState !== 'reconnecting'" class="orbit" aria-hidden="true"></span>
      <strong>{{ statusLabel }}</strong>
      <small v-if="phase === 'Running' && connectionState === 'reconnecting'">The browser connection closed. We’ll retry automatically.</small>
      <small v-else-if="phase === 'Pending'">The agent requested a browser. It appears here automatically.</small>
    </div>
  </section>
</template>

<style scoped>
.browser-pane { --frame: var(--accent); position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0; height: 100%; box-sizing: border-box; overflow: hidden; border: 4px solid var(--frame); border-top: 0; border-radius: 18px; background: var(--frame); }
.browser-strip { flex: none; display: flex; align-items: center; gap: 12px; min-height: 48px; padding: 0 6px 0 12px; color: var(--on-accent); font-size: 15px; }
.browser-strip button { flex: none; min-height: 36px; padding: 0 14px; border-radius: 10px; font-size: 14px; font-weight: 600; }
.browser-strip button:not(.save-download) { border: 0; background: var(--bg); color: var(--text); }
.browser-mark { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.strip-gap { flex: 1; }
.short, .browser-strip .cover { display: none; }
/* Narrow, who shares the browser and whether it is connected were both cut to a few letters: the short
   words, and the state on a line of its own while there is one. */
@container (max-width: 640px) {
  .long { display: none; } .short { display: inline; }
  .browser-strip { flex-wrap: wrap; gap: 0 8px; }
  .browser-strip .browser-state { order: 3; flex: 0 0 100%; padding-bottom: 6px; font-size: 14px; }
  .browser-pane:has(.browser-state) { --strip: 76px; }
}
/* Above the chat on a phone: this button in the place of Pop out, which there only opens a tab. */
@media (max-width: 640px) {
  .browser-strip .cover { display: block; }
  .browser-strip .pop-out { display: none; }
  .browser-pane { border-radius: 0; }
}
@container (max-width: 640px) {
  .browser-strip:has(.save-download) .browser-mark { font-size: 14px; }
  .browser-strip:has(.save-download) button { padding-inline: 8px; }
  .browser-strip .browser-state.is-notice { white-space: normal; }
}
@container (max-width: 820px) {
  .browser-strip:has(.save-download) .browser-mark .long { display: none; }
  .browser-strip:has(.save-download) .browser-mark .short { display: inline; }
}
@container (max-width: 530px) {
  .browser-strip:has(.save-download[aria-pressed=true]) { gap: 0 4px; padding-left: 6px; }
  .browser-strip:has(.save-download[aria-pressed=true]) .with-agent { display: none; }
}
@container (max-width: 370px) {
  .browser-strip:has(.save-download) .with-agent { display: none; }
}
@media (pointer: coarse), (max-width: 760px) { .browser-strip button { min-height: 44px; } }
.browser-state { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.browser-state.is-notice { font-weight: 600; }
.browser-canvas { flex: 1; min-height: 0; overflow: hidden; border-radius: 13px; background: var(--pane-canvas); }
.browser-canvas :deep(canvas) { outline: none; }
.browser-pane.standalone { --strip: 0px; border: 0; border-radius: 0; background: var(--pane-canvas); }
.standalone :is(.browser-canvas, .browser-overlay) { border-radius: 0; }
.browser-notice { position: absolute; z-index: 1; top: 12px; left: 50%; max-width: calc(100% - 24px); box-sizing: border-box; transform: translateX(-50%); padding: 8px 14px; border-radius: 10px; background: var(--accent); color: var(--on-accent); font-size: 14px; font-weight: 600; pointer-events: none; }
.browser-overlay { position: absolute; inset: var(--strip, 48px) 0 0; border-radius: 13px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 24px; text-align: center; color: var(--pane-text); background: radial-gradient(circle at 50% 42%, color-mix(in srgb, var(--accent) 9%, transparent), transparent 34%), var(--pane-canvas); }
.browser-overlay strong { font: 600 13px var(--ui); }
.browser-overlay small { max-width: 330px; color: var(--pane-muted); font: 11px/1.55 var(--ui); }
.orbit { width: 23px; height: 23px; border: 1px solid var(--pane-line-2); border-top-color: var(--accent); border-radius: 50%; animation: orbit .9s linear infinite; }
.is-failed .orbit { border-radius: 6px; border-color: var(--danger); animation: none; transform: rotate(45deg); }
@keyframes orbit { to { transform: rotate(360deg); } }
</style>
