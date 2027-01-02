<script setup>
import DownloadLines from './DownloadLines.vue'
import ComposerIconButton from './ComposerIconButton.vue'
import ComposerSendButton from './ComposerSendButton.vue'
import ComposerStopButton from './ComposerStopButton.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onShownAgain } from '../../lib/shown-again.js'
import { api, getSharedTranscript, sharedTerminalUrl, terminalUrl } from '../../api.js'
import { limitHandshake } from '../../lib/handshake.js'
import { reconnectDelay, watchResume } from '../../lib/reconnect.js'
import { createChatLog } from '../../lib/chat.js'
import { isBrowserType, typedSecret } from '../../lib/work-steps.js'
import { addToDraft, beginSend, chatDrafts as sessionDrafts, endSend, openDraftAttachments, sendErrors, sending, setText } from '../../lib/session-drafts.js'
import { DELIVERY_LOST, followDelivery, takeDelivery } from '../../lib/chat-delivery.js'
import { renderMarkdown } from '../../lib/markdown.js'
import { renderMermaidBlocks } from '../../lib/mermaid.js'
import ChatAttachments from '../ChatAttachments.vue'
import VoiceInput from './VoiceInput.vue'
import ConversationButton from './ConversationButton.vue'
import ConversationNotice from './ConversationNotice.vue'
import { streamEntries } from '../../lib/speech/final-answer.js'
import WorkLog from './WorkLog.vue'
import MessageActions from './MessageActions.vue'

const props = defineProps({ dictation: String, session: Object, readonly: { type: Boolean, default: false }, sharedToken: { type: String, default: null },
  // As in WorkspaceComposer: 'on', null or { reason }.
  conversation: { type: [Object, String], default: null } })
const emit = defineEmits(['status', 'activity', 'converse', 'converse-refused', 'entries'])

const scroller = ref(null)
const text = computed({ get: () => sessionDrafts.get(props.session.id) || '', set: value => setText(sessionDrafts, props.session.id, value) })
const fileInput = ref(null)
const composerInput = ref(null)
// The box grows with what is typed, up to its cap, and shrinks back once sent (#665): a fixed
// three-line box took that height from the conversation even while empty.
function fitInput() {
  const el = composerInput.value
  if (!el) return
  el.style.height = 'auto'
  if (el.scrollHeight) el.style.height = `${Math.min(el.scrollHeight, 180)}px`
}
watch(text, () => { void nextTick(fitInput) })
const dictating = ref(false)
function appendSpeech(words) {
  addToDraft(sessionDrafts, props.session.id, words)
  void nextTick(() => composerInput.value?.focus())
}
const connectionStatus = ref('connecting…')
const following = ref(true)
const deliveryError = computed(() => sendErrors.get(props.session.id) || '')
let ws, reconnectTimer
// Possibly sent by an earlier view of this session, whose socket still waits for the answer.
const pendingTurn = computed(() => sending.get(props.session.id) || null)
let disposed = false
let connectionGeneration = 0
let reconnectAttempt = 0
// Set once a socket for this session has opened; see onopen.
let hasConnected = false
let stopResumeWatch

const log = createChatLog()
// chat.js stays framework-free; a version counter makes its mutations reactive.
const version = ref(0)
const items = computed(() => { void version.value; return log.items.slice() })
const drafts = computed(() => { void version.value; return log.drafts.filter(d => d.text) })
const busy = computed(() => { void version.value; return log.busy })
watch(busy, value => emit('activity', { state: value ? 'working' : 'idle', source: 'stream' }))

// Only for the mode: a stream event arrives many times a second.
watch([version, () => props.conversation], () => { if (props.conversation === 'on') emit('entries', streamEntries(log.items)) })

const isLive = computed(() => ['Running', 'Pending'].includes(props.session?.phase))
const canSend = computed(() => isLive.value && !props.readonly)
const canAttach = computed(() => canSend.value && !pendingTurn.value && !props.sharedToken)
const attachmentVersion = ref(0)
let { queue: attachmentQueue, leave: leaveAttachments } = openAttachments(props.session.id)
const attachmentItems = computed(() => {
  void attachmentVersion.value
  return attachmentQueue.items.slice()
})
const readyAttachments = computed(() => attachmentItems.value.filter(item => item.state === 'ready'))
const attachmentsSettled = computed(() => attachmentItems.value.every(item => item.state === 'ready'))
const canSubmit = computed(() => canSend.value && !dictating.value && !pendingTurn.value && attachmentsSettled.value &&
  connectionStatus.value === 'connected' && Boolean(text.value.trim() || readyAttachments.value.length))

function openAttachments(sessionId) {
  return openDraftAttachments(sessionId, api, () => { attachmentVersion.value += 1 })
}

function feed(data) {
  if (pendingTurn.value) takeDelivery(data, props.session.id, pendingTurn.value)
  log.feed(data)
  version.value += 1
  scrollToEnd()
}

// Follow new output only while the reader is already at the bottom. Every streamed frame
// calls feed(), so pinning unconditionally yanked the view back down several times a second:
// on a phone the user could neither read earlier output nor operate the chat. The flag is
// updated from the reader's own scroll events, not measured at update time, so a large chunk
// arriving in one frame cannot be mistaken for the reader having scrolled away.
const STICK_THRESHOLD_PX = 48
let stickToBottom = true
let stopShownWatch
function onScroll() {
  const el = scroller.value
  // Hidden, every number is 0 and reads as "at the end".
  if (!el?.clientHeight) return
  stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD_PX
  following.value = stickToBottom
}

let scrollQueued = false
function scrollToEnd({ force = false } = {}) {
  if (force) stickToBottom = true
  following.value = stickToBottom
  if (scrollQueued) return
  scrollQueued = true
  nextTick(() => {
    scrollQueued = false
    const el = scroller.value
    if (el && stickToBottom) el.scrollTop = el.scrollHeight
    // Diagram placeholders may have (re)appeared with this update; cheap no-op otherwise.
    if (el) void renderMermaidBlocks(el)
  })
}

function clearReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = undefined
}

// The message sent on this socket can no longer be answered. One from an earlier view is not on it.
function loseTurn(socket) {
  if (socket && pendingTurn.value?.socket === socket) endSend(props.session.id, pendingTurn.value, DELIVERY_LOST)
}

// The view turns away from `sessionId` while its message may still be on the way.
function leaveTurn(sessionId) {
  const message = sending.get(sessionId)
  if (!ws || message?.socket !== ws) return
  followDelivery(ws, sessionId, message)
  ws = undefined
}

function closeSocket() {
  connectionGeneration += 1
  clearReconnect()
  const socket = ws
  loseTurn(socket)
  ws = undefined
  connectionStatus.value = 'disconnected'
  if (socket) {
    socket.onclose = null
    socket.onmessage = null
    socket.onerror = null
    socket.onopen = null
    socket.close()
  }
}

function scheduleReconnect() {
  clearReconnect()
  if (disposed || !isLive.value) return
  reconnectTimer = setTimeout(connect, reconnectDelay(reconnectAttempt++))
}

async function connect() {
  if (disposed || !isLive.value) return
  clearReconnect()
  const generation = ++connectionGeneration
  const sessionId = props.session.id
  let url
  try {
    url = props.sharedToken ? sharedTerminalUrl(props.sharedToken) : await terminalUrl(sessionId)
  } catch {
    // No access token while the network or the identity provider is away. Unhandled, this
    // ended the retries for good (TerminalPane.vue has the same case).
    if (!disposed && generation === connectionGeneration && sessionId === props.session.id) scheduleReconnect()
    return
  }
  if (disposed || generation !== connectionGeneration || sessionId !== props.session.id) return

  const socket = new WebSocket(url)
  ws = socket
  limitHandshake(socket)
  socket.onopen = () => {
    if (disposed || ws !== socket) return
    reconnectAttempt = 0
    // Every socket that attaches is sent the whole stream again; fed on top of what the last
    // socket built, a reconnect listed every message twice.
    if (hasConnected) {
      log.reset()
      version.value += 1
    }
    hasConnected = true
    emit('status', 'connected')
    connectionStatus.value = 'connected'
  }
  socket.onmessage = event => {
    if (!disposed && ws === socket && typeof event.data === 'string') feed(event.data)
  }
  socket.onclose = () => {
    if (disposed || ws !== socket) return
    loseTurn(socket)
    ws = undefined
    connectionStatus.value = 'disconnected'
    emit('status', 'disconnected')
    scheduleReconnect()
  }
  socket.onerror = () => {
    if (!disposed && ws === socket) emit('status', 'error')
  }
}

async function transcript() {
  const sessionId = props.session.id
  emit('status', 'history')
  let saved = ''
  try {
    saved = props.sharedToken ? await getSharedTranscript(props.sharedToken) : await api.getTranscript(sessionId)
  } catch { saved = '' }
  if (!disposed && sessionId === props.session.id) feed(saved || '')
}

function addFiles(files) {
  if (canAttach.value && files?.length) attachmentQueue.add(files)
}

function pasteFiles(event) {
  const files = event.clipboardData?.files
  if (files?.length) {
    event.preventDefault()
    addFiles(files)
  }
}

function dropFiles(event) {
  addFiles(event.dataTransfer?.files)
}

function submit() {
  const value = text.value.trim()
  if (!canSubmit.value || ws?.readyState !== WebSocket.OPEN) return
  sendErrors.delete(props.session.id)
  const ids = readyAttachments.value.map(item => item.id)
  try {
    // getRandomValues also works on local HTTP origins; randomUUID requires HTTPS.
    const clientTurnId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    const payload = { type: 'chat', text: value, clientTurnId, ...(ids.length ? { attachments: ids } : {}) }
    ws.send(JSON.stringify(payload))
    beginSend(props.session.id, { id: clientTurnId, socket: ws, text: text.value, keys: readyAttachments.value.map(item => item.key) })
    // Sending asks to see the reply, so re-pin even from a scrolled-up position.
    scrollToEnd({ force: true })
  } catch { sendErrors.set(props.session.id, 'Could not send. Your draft and attachments are still here.') }
}

// Conversation mode's words, as in WorkspaceComposer.
async function sendWords(words) {
  const occupied = !!text.value.trim() || attachmentItems.value.length > 0
  addToDraft(sessionDrafts, props.session.id, words)
  if (occupied) return 'draft'
  if (!canSubmit.value) return false
  submit()
  const id = props.session.id, turn = sending.get(id)
  if (!turn) return false
  await new Promise(resolve => {
    const done = watch(() => sending.get(id), now => { if (now !== turn) { done(); resolve() } })
  })
  return !sendErrors.get(id)
}
defineExpose({ sendWords, interrupt, waiting: computed(() => !!pendingTurn.value), entries: () => streamEntries(log.items) })

function interrupt() {
  if (canSend.value && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'interrupt' }))
}

function quote(value) {
  text.value += `${text.value ? '\n\n' : ''}${value.split('\n').map(line => '> ' + line).join('\n')}\n\n`
  composerInput.value?.focus()
}

function composerKey(event) {
  if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing) {
    event.preventDefault()
    submit()
  }
}

// See TerminalPane.vue's onResume: retry now, replace an open socket only when it is stale.
function onResume({ stale }) {
  if (disposed || !isLive.value) return
  const state = ws?.readyState
  if (state === 0) return
  if (state === 1 && !stale) return
  reconnectAttempt = 0
  if (state === 1) closeSocket()
  connect()
}

function reconnectForCurrentSession() {
  closeSocket()
  reconnectAttempt = 0
  hasConnected = false
  leaveAttachments()
  ;({ queue: attachmentQueue, leave: leaveAttachments } = openAttachments(props.session.id))
  attachmentVersion.value += 1
  log.reset()
  version.value += 1
  stickToBottom = true
  if (isLive.value) connect()
  else transcript()
}

function pretty(value) {
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}

const secretTypedBy = block => isBrowserType(block.name) && !block.isError ? typedSecret(block.result) : null
function clip(value) {
  return value.length > 4000 ? value.slice(0, 4000) + '\n…' : value
}

onMounted(() => {
  stopResumeWatch = watchResume(onResume)
  stopShownWatch = onShownAgain(scroller.value, () => { if (stickToBottom) scroller.value.scrollTop = scroller.value.scrollHeight })
  if (isLive.value) connect()
  else transcript()
})

watch(() => props.session.id, (_id, previous) => {
  leaveTurn(previous)
  reconnectForCurrentSession()
})
watch(isLive, (live, wasLive) => {
  if (live && !wasLive) connect()
  else if (!live && wasLive) closeSocket()
})

onBeforeUnmount(() => {
  disposed = true
  stopResumeWatch?.()
  stopShownWatch?.()
  leaveTurn(props.session.id)
  closeSocket()
  leaveAttachments()
})
</script>
<template>
  <div class="pane">
    <div ref="scroller" class="chat-scroll" data-chat-scroll @scroll.passive="onScroll">
      <div class="chat-inner">
        <div v-if="!items.length && !drafts.length" class="empty">
          <span class="workspace-symbol" aria-hidden="true">✳</span><h2>What shall we build?</h2>
          {{ isLive ? 'Send a message to start the conversation.' : 'No saved conversation.' }}
        </div>
        <template v-for="(item, i) in items" :key="i">
          <div v-if="item.kind === 'user'" class="bubble user" data-chat-user>
            <pre v-if="item.text">{{ item.text }}</pre>
            <ChatAttachments v-if="item.attachments?.length" :items="item.attachments" :retry="() => {}"
              :remove="() => {}" transcript />
            <MessageActions v-if="item.text" :text="item.text" :can-quote="canSend" @quote="quote" />
          </div>
          <div v-else-if="item.kind === 'assistant'" class="bubble assistant" data-chat-assistant>
            <template v-for="(block, j) in item.blocks" :key="j">
              <div v-if="block.type === 'text'" class="md" v-html="renderMarkdown(block.text)"></div>
              <details v-else-if="block.type === 'thinking'" class="fold thinking">
                <summary>Thinking</summary>
                <div class="md muted-md" v-html="renderMarkdown(block.text)"></div>
              </details>
              <WorkLog v-else-if="block.type === 'tool'" :label="block.name" :failed="block.isError"
                :state="block.isError ? 'failed' : block.result === null ? 'running…' : 'done'" :data-chat-tool="block.name">
                <pre>{{ pretty(block.input) }}</pre>
                <pre v-if="block.result">{{ clip(block.result) }}</pre>
              </WorkLog>
              <p v-if="secretTypedBy(block)" class="typed-secret" data-typed-secret>Typed <b>{{ secretTypedBy(block).name }}</b> on {{ secretTypedBy(block).site }}</p>
            </template>
            <MessageActions v-if="item.blocks.some(b => b.type === 'text')"
              :text="item.blocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n')" :can-quote="canSend" @quote="quote" />
          </div>
          <ConversationNotice v-else-if="item.kind === 'notice'" :item="item.note" />
          <div v-else-if="item.kind === 'stderr'" class="note err"><pre>{{ item.text }}</pre></div>
          <div v-else-if="item.kind === 'exit'" class="note">{{ item.text }}</div>
          <div v-else class="note">{{ item.text }}</div>
        </template>
        <DownloadLines />
        <div v-if="drafts.length" class="bubble assistant" data-chat-draft>
          <template v-for="draft in drafts" :key="draft.index">
            <details v-if="draft.type === 'thinking'" class="fold thinking" open>
              <summary>Thinking…</summary>
              <div class="md muted-md" v-html="renderMarkdown(draft.text)"></div>
            </details>
            <div v-else class="md" v-html="renderMarkdown(draft.text)"></div>
          </template>
        </div>

      </div>
    </div>
    <button v-if="!following" type="button" class="jump-latest" @click="scrollToEnd({ force: true })">↓ Jump to latest</button>
    <!-- The parent's activity line ("Working…") sits above the composer, as in the terminal
         session's Workspace (#686): mounted under it, it pushed the input row 28 px up at every turn
         start and back at its end, so a tap aimed at Send or Stop could land elsewhere. -->
    <slot name="activity" />
    <div v-if="canSend" v-show="conversation !== 'on'" class="composer message-composer" @dragover.prevent @drop.prevent="dropFiles">
      <ChatAttachments v-if="attachmentItems.length" :items="attachmentItems"
        :retry="attachmentQueue.retry" :remove="attachmentQueue.remove" />
      <textarea ref="composerInput" v-model="text" :disabled="!canSend" data-chat-input rows="1" aria-label="Message the agent" placeholder="Message to the agent · paste, drop or attach files"
        @paste="pasteFiles" @keydown="composerKey"></textarea>
      <!-- One row of the shared controls (#665), as in the terminal session's composer: Stop and
           Send are marks named by their aria-label and title. -->
      <div class="composer-row">
        <input v-if="canAttach" ref="fileInput" class="file-input" type="file" multiple
          @change="addFiles($event.target.files); $event.target.value = ''">
        <ComposerIconButton v-if="canAttach" class="attach" data-chat-attach aria-label="Attach files" title="Attach files"
          @click="fileInput?.click()" />
        <slot name="controls" />
        <span class="row-gap"></span>
        <slot name="model" />
        <VoiceInput v-if="!sharedToken && !pendingTurn && ['hub', 'browser'].includes(dictation)"
          :key="session.id + ':' + dictation" :mode="dictation"
          @busy="dictating = $event" @transcript="appendSpeech" />
        <ConversationButton v-if="conversation && conversation !== 'on' && !text && !attachmentItems.length && !dictating && !pendingTurn" :reason="conversation.reason"
          @start="emit('converse')" @refused="emit('converse-refused', $event)" />
        <ComposerStopButton :working="busy" :disabled="!busy" data-chat-stop @click="interrupt" />
        <ComposerSendButton type="button" data-chat-send :aria-label="pendingTurn ? 'Sending…' : 'Send'" :title="pendingTurn ? 'Sending…' : 'Send'" :aria-busy="pendingTurn ? 'true' : undefined" :disabled="!canSubmit" @click="submit" />
      </div>
      <div class="composer-footer"><span>{{ session.agent || 'Agent' }} · {{ connectionStatus }}</span><span>Enter to send · Shift+Enter for newline</span></div>
      <p v-if="deliveryError" class="delivery-error" role="alert">{{ deliveryError }}</p>
    </div>
  </div>
</template>
<style scoped>
.pane { position: relative; flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--bg); }
.chat-scroll { flex: 1; overflow-y: auto; min-height: 0; }
.chat-inner { max-width: 840px; margin: auto; padding: 32px; display: flex; flex-direction: column; gap: 24px; }
.empty { color: var(--muted-3); font-size: 13px; padding: 24px 0; text-align: center; }
.bubble { font-size: 16px; line-height: 1.5; }
.bubble.user { align-self: flex-end; max-width: 88%; background: var(--soft); border-radius: 18px 18px 4px 18px; padding: 12px 17px; }
.bubble.user pre { margin: 0; white-space: pre-wrap; word-break: break-word; font: 16px/1.5 var(--ui); color: var(--text); }
.bubble.assistant { align-self: stretch; color: var(--text); display: flex; flex-direction: column; gap: 8px; }
.muted-md { color: var(--muted-2); font-size: 13px; }
.fold { border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel); }
.fold summary { display: flex; align-items: center; gap: 8px; padding: 7px 12px; font-size: 12px; font-weight: 600; color: var(--muted-2); cursor: pointer; user-select: none; }
.fold summary:hover { color: var(--text); }
.fold[open] summary { border-bottom: 1px solid var(--border); }
.fold > .md { padding: 10px 12px; }
.typed-secret { margin: 0; color: var(--muted); font-size: 15px; overflow-wrap: anywhere; } .typed-secret b { color: var(--strong); font-weight: 600; }
.note { align-self: center; color: var(--muted-3); font-size: 12px; }
.note.err { align-self: stretch; color: var(--danger); }
.note.err pre { margin: 0; white-space: pre-wrap; word-break: break-word; font: 12px/1.5 var(--mono); }
.composer button:not(.composer-icon, .composer-stop) { padding: 0 10px; font-size: 12px; white-space: nowrap; }
.composer .attach:hover { color: var(--accent); }
.file-input { display: none; }
.composer { display: flex; flex-direction: column; flex-shrink: 0; gap: 4px; width: calc(100% - 64px); max-width: 840px; align-self: center; box-sizing: border-box; padding: 12px 6px 6px; margin: 6px 0 10px; border-radius: 22px; background: var(--panel-2); }
.composer:has(textarea:focus-visible) { box-shadow: 0 0 0 2px var(--accent); }
.composer > :is(textarea, .composer-footer) { margin-inline: 14px; }
/* The shared gap (#665): a touch control's hit area reaches into half of it on each side, and
   above the row by (hit - drawn) / 2, which the margin keeps off the text field. */
.composer-row { display: flex; align-items: center; gap: var(--composer-gap); flex-wrap: nowrap; min-width: 0;
  margin-top: max(0px, calc((var(--composer-hit) - var(--composer-target)) / 2 - 4px)); }
.composer-row > .row-gap { flex: 1 1 0; min-width: 0; }
.composer textarea { display: block; min-width: 0; min-height: 24px; max-height: 180px; resize: none; overflow-y: auto; font: 16px/1.5 var(--ui); border: 0; padding: 0; background: transparent; box-shadow: none; }
.composer textarea:placeholder-shown { overflow-y: hidden; }
.composer textarea::placeholder { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* With a finger the whole field is a 44 px target, one line high. */
@media (pointer: coarse) { .composer textarea { min-height: 44px; padding-block: 11px; box-sizing: border-box; } }
.composer-footer { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; color: var(--muted-3); font-size: 10px; }
.delivery-error { margin: 0; color: var(--danger); font-size: 12px; }
.workspace-symbol { display: block; margin: 40px 0 16px; font-size: 36px; color: var(--accent); }
.empty h2 { color: var(--strong); font-size: 24px; font-weight: 500; }
.jump-latest { position: absolute; left: 50%; bottom: 240px; transform: translateX(-50%); border-radius: 20px; font-size: 12px; padding: 7px 14px; }
@media(max-width: 640px) { .chat-inner { padding: 20px 16px; } .composer { width: calc(100% - 20px); } }
@media (max-width: 640px) { .composer { padding-inline: 6px; } }
</style>
