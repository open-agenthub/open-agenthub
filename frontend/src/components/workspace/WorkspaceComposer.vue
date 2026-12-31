<script setup>
import ComposerIconButton from './ComposerIconButton.vue'
import ComposerSendButton from './ComposerSendButton.vue'
import ComposerStopButton from './ComposerStopButton.vue'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { addToDraft, beginSend, clearSent, endSend, failSend, heldQueues, openDraftAttachments, releaseQueue, sendErrors, sending, setQueue, setText, workspaceDrafts as drafts, workspaceQueues as queues } from '../../lib/session-drafts.js'
import { completeCommand, leadingCommand, rankCommands, slashQuery } from '../../lib/slash-commands.js'
import { api } from '../../api.js'
import { terminalSafeFile } from '../../lib/attachments.js'
import VoiceInput from './VoiceInput.vue'
import ConversationButton from './ConversationButton.vue'
import ChatAttachments from '../ChatAttachments.vue'
// enabled: the agent takes input now. queueable: it will soon — the pod is starting or resuming,
// or the agent socket is not connected yet — so a message is held and sent once enabled (#115).
// working: a turn runs (or waits for an approval or answer inside it), so Stop has something to stop.
// loadCommands: resolves to the agent's slash commands ({ commands: [...] }); absent, or failing
// (an older runtime, a shared link), the composer offers no completion and still sends.
// attach: resolves uploaded file ids to the paths the session agent materialized them at, which
// send then pastes ahead of the text (#148); absent (a shared link), files cannot be attached.
// A phone gets the short placeholder (council S6): the long one wrapped inside a one-line field and
// showed a scrollbar in an empty composer.
const phoneQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 640px)') : null
const phone = ref(!!phoneQuery?.matches)
const onPhoneChange = event => { phone.value = event.matches }
phoneQuery?.addEventListener?.('change', onPhoneChange)
onBeforeUnmount(() => phoneQuery?.removeEventListener?.('change', onPhoneChange))
const props = defineProps({ dictation: String, sessionId: String, enabled: Boolean, working: Boolean, queueable: Boolean, disabledHint: String, suggestion: String, send: Function, interrupt: Function, loadCommands: Function, attach: Function,
  // Conversation mode: 'on' while it stands in this composer's place, null where it is not offered, else { reason }.
  conversation: { type: [Object, String], default: null } })
// sent: a message reached the agent's terminal; the view follows it until the agent takes it (#153).
const emit = defineEmits(['sent', 'converse', 'converse-refused'])
const text = computed({ get: () => drafts.get(props.sessionId) || '', set: value => setText(drafts, props.sessionId, value) })
const dismissedSuggestion = ref('')
const ghost = computed(() => props.enabled && !pending.value && !text.value && !attachmentItems.value.length &&
  props.suggestion && props.suggestion !== dismissedSuggestion.value ? props.suggestion : '')
watch(() => props.suggestion, value => { dismissedSuggestion.value = text.value ? value : '' })
watch(text, value => { if (value && props.suggestion) dismissedSuggestion.value = props.suggestion })
const input = ref(null)
// The session's, not this composer's: opened again during a send, it waits for that one to end.
const message = computed(() => sending.get(props.sessionId))
const pending = computed(() => !!message.value)
const owner = Symbol('composer')
const dictating = ref(false)
function appendSpeech(words) {
  // Preserve edits made during transcription, including a deliberate trailing newline.
  addToDraft(drafts, props.sessionId, words)
  void nextTick(() => {
    input.value?.focus()
    input.value?.setSelectionRange(text.value.length, text.value.length)
  })
}
const error = computed({ get: () => sendErrors.get(props.sessionId) || '', set: value => setText(sendErrors, props.sessionId, value) })
const queued = computed(() => queues.get(props.sessionId) || [])
const held = computed(() => heldQueues.get(props.sessionId))
const accepting = computed(() => props.enabled || props.queueable)
const sendLabel = computed(() => pending.value ? 'Sending…' : props.enabled ? 'Send' : 'Queue')
const fileInput = ref(null)
const attachmentVersion = ref(0)
let { queue: attachments, leave: leaveAttachments } = openAttachments(props.sessionId)
const attachmentItems = computed(() => { void attachmentVersion.value; return attachments.items.slice() })
const readyAttachments = computed(() => attachmentItems.value.filter(item => item.state === 'ready'))
const attachmentsSettled = computed(() => attachmentItems.value.every(item => item.state === 'ready'))
const canAttach = computed(() => accepting.value && !!props.attach && !pending.value)
const hasContent = computed(() => !!text.value.trim() || readyAttachments.value.length > 0)
function openAttachments(sessionId) {
  return openDraftAttachments(sessionId, api, () => { attachmentVersion.value += 1 })
}
// What a queued message keeps of an attachment: the stored file, not the upload in progress.
function attachmentRecord(item) {
  return { id: item.id, name: item.name, mimeType: item.mimeType, size: item.size }
}
let generation = 0
function dequeue(id, item) { setQueue(id, (queues.get(id) || []).filter(entry => entry !== item)) }
watch(() => props.sessionId, (id, previous) => {
  generation += 1
  dismissedSuggestion.value = ''
  commands.value = []
  commandsLoadedAt = 0
  leaveAttachments()
  ;({ queue: attachments, leave: leaveAttachments } = openAttachments(id))
  attachmentVersion.value += 1
  void flush()
})
// Sends what was queued, oldest first, one at a time: the CLI takes the second message as its
// next prompt only after the first was submitted, and two pastes interleaved in its input box
// would arrive as one garbled turn. An entry leaves the queue only once its send resolved, so
// a reconnect in between retries it rather than losing it — and never sends it twice, because
// a send that failed before writing anything says so (`retryable`). A send that failed after
// it may have reached the terminal goes back to the draft with the reason instead: a person can
// check the terminal, a retry here could not tell whether it would be the second copy. What was queued
// after it is held until the person has sent that draft again or chosen to continue. All of that also
// when the composer is gone by the time the send ends.
async function flush() {
  const id = props.sessionId, current = generation
  while (props.enabled && generation === current && !sending.has(id) && !heldQueues.has(id) && queues.get(id)?.length) {
    const [next] = queues.get(id)
    const files = next.attachments || []
    const sent = beginSend(id, { owner, item: next })
    try {
      await handOver(next.text, files, current)
    } catch (e) {
      if (!endSend(id, sent)) return
      // An occupied or unreadable prompt needs the person's attention.
      // Retrying is safe, but waiting silently for a reconnect would hide the reason.
      if (e?.retryable && !e.inputBlocked && (generation !== current || accepting.value)) return
      dequeue(id, next)
      restoreToDraft(id, [next])
      failSend(id, e?.message || 'Message could not be sent. It is back in your draft.')
      return
    }
    if (!endSend(id, sent)) return
    dequeue(id, next)
    if (generation === current) emitSent(next.text, files)
  }
}
async function handOver(value, files, current) {
  if (!files.length) return props.send(value)
  // A failure here wrote nothing, but materializing again would not help a refusal
  // either: the message goes back to the draft with its files and the reason.
  let paths
  try { paths = await props.attach(files.map(file => file.id)) } catch (e) { throw Object.assign(e, { retryable: false }) }
  // By now `send` may belong to another session's agent.
  if (generation !== current) throw Object.assign(new Error('The session was left before the message was sent. Your draft is still here.'), { retryable: true })
  return props.send(value, { paths })
}
watch(() => props.enabled, enabled => { if (enabled) void flush() })
// An earlier composer's send has ended; what is still queued is this one's to send. Not after its own,
// where a message that stays queued would be tried again without end.
watch(message, (now, before) => { if (!now && before.owner !== owner) void flush() })
// A queue kept from an earlier mount of this session may meet an agent that is already up.
void flush()
// The session will not take input after all (it failed to start, or was stopped): what was
// queued goes back into the composer rather than vanishing with the queue.
watch(accepting, (now, before) => {
  if (!before || now) return
  // The one on its way is not over yet; flush() decides about it.
  const waiting = queued.value.filter(item => item !== message.value?.item)
  if (!waiting.length) return
  restoreToDraft(props.sessionId, waiting)
  setQueue(props.sessionId, queued.value.filter(item => !waiting.includes(item)))
})
function restoreToDraft(id, items) {
  const texts = items.map(item => item.text), draft = drafts.get(id) || ''
  // While the queue is held, the draft is the message that came before it.
  const parts = (heldQueues.has(id) ? [draft, ...texts] : [...texts, draft]).filter(part => part.trim())
  setText(drafts, id, parts.join('\n\n'))
  const files = items.flatMap(item => item.attachments || [])
  if (!files.length) return
  const { queue, leave } = openDraftAttachments(id, api, () => {})
  queue.adopt(files)
  leave()
}
function withdraw(item) { dequeue(props.sessionId, item) }
function editQueued(item) {
  restoreToDraft(props.sessionId, [item])
  withdraw(item)
  input.value?.focus()
}
function continueQueue() {
  releaseQueue(props.sessionId)
  void flush()
  input.value?.focus()
}
function emitSent(value, files) {
  if (files.length) emit('sent', value, { fileIds: files.map(file => file.id) })
  else emit('sent', value)
}
async function submit() {
  if (dictating.value || pending.value || !hasContent.value || !attachmentsSettled.value) return
  const files = readyAttachments.value.map(attachmentRecord)
  if (!props.enabled) {
    if (!props.queueable) return
    // Ids only key the list; they are unique within the session's queue, which outlives a mount.
    const id = Math.max(0, ...queued.value.map(item => item.id)) + 1
    const item = { id, at: new Date().toISOString(), text: text.value, ...(files.length ? { attachments: files } : {}) }
    // The message a held queue waits for keeps its place before the others.
    setQueue(props.sessionId, held.value ? [item, ...queued.value] : [...queued.value, item])
    releaseQueue(props.sessionId)
    text.value = ''
    attachments.clearReady()
    error.value = ''
    return true
  }
  const id = props.sessionId, value = text.value, current = generation
  const sent = beginSend(id, { owner, at: new Date().toISOString(), text: value, keys: readyAttachments.value.map(item => item.key) })
  try {
    await handOver(value, files, current)
  } catch (e) {
    // Written nothing and nobody here: the draft says enough.
    if (endSend(id, sent) && (generation === current || !e.retryable)) failSend(id, e.message || (files.length
      ? 'Message could not be sent. Your draft and attachments are still here.'
      : 'Message could not be sent. Your draft is still here.'))
    return
  }
  if (!endSend(id, sent)) return
  // Also when the person has left meanwhile: the kept draft would bring back a message that was sent.
  clearSent(drafts, id, sent)
  if (generation === current) emitSent(value, files)
  releaseQueue(id)
  sendErrors.delete(id)
  // Gone meanwhile, the composer now on screen goes on (watch(message) above).
  if (generation === current) void flush()
  return true
}
function addFiles(list, pasted = false) {
  const files = Array.from(list || [])
  if (!canAttach.value || !files.length) return
  const now = new Date()
  attachments.add(files.map((file, index) => terminalSafeFile(file, { pasted, now, index })))
}
// Text wins over a file in the same paste, as in the terminal: a copied spreadsheet range or a
// rich-text selection also carries a picture of itself, and the person meant the text.
function pasteFiles(event) {
  if (!props.attach || event.clipboardData?.getData('text/plain')) return
  const files = event.clipboardData?.files
  if (files?.length) {
    event.preventDefault()
    addFiles(files, true)
  }
}
async function stop() {
  try { await props.interrupt() } catch { error.value = 'Could not interrupt. Open the terminal to check the connection.' }
}
// Slash-command completion. The list is fetched when "/" is first typed and again after a
// while, so a skill added during the session shows up without reloading the page.
const COMMANDS_TTL_MS = 30000
const commands = ref([])
const caret = ref(0)
const menuIndex = ref(0)
const dismissed = ref(null)
let commandsLoadedAt = 0
let loadingCommands = null
const query = computed(() => accepting.value && props.loadCommands ? slashQuery(text.value, caret.value) : null)
const matches = computed(() => query.value === null || dismissed.value === text.value.split(/\s/)[0]
  ? [] : rankCommands(commands.value, query.value))
const menuOpen = computed(() => matches.value.length > 0)
const draftCommand = computed(() => leadingCommand(text.value, commands.value))
function ensureCommands() {
  if (loadingCommands || (commandsLoadedAt && Date.now() - commandsLoadedAt < COMMANDS_TTL_MS)) return
  const current = generation
  loadingCommands = Promise.resolve().then(() => props.loadCommands())
    .then(result => {
      if (generation !== current) return
      commands.value = Array.isArray(result?.commands) ? result.commands : []
      commandsLoadedAt = Date.now()
    })
    // A pod still starting answers 503: asked again a few seconds later rather than a full TTL.
    .catch(() => { if (generation === current) commandsLoadedAt = Date.now() - COMMANDS_TTL_MS + 3000 })
    .finally(() => { loadingCommands = null })
}
watch(query, value => { menuIndex.value = 0; if (value !== null) ensureCommands() })
// The list is scrollable; a highlight moved past its edge by the arrow keys is brought into view.
watch(menuIndex, index => {
  void nextTick(() => document.getElementById(`slash-${props.sessionId}-${index}`)?.scrollIntoView?.({ block: 'nearest' }))
})
function trackCaret() { caret.value = input.value?.selectionStart ?? text.value.length }
// The box grows with what is typed, up to its cap, and shrinks back once sent: a fixed three-line
// box took that height from the conversation even while empty.
const MAX_INPUT_PX = 240
function fitInput() {
  const el = input.value
  if (!el) return
  el.style.height = 'auto'
  if (el.scrollHeight) el.style.height = `${Math.min(el.scrollHeight, MAX_INPUT_PX)}px`
}
watch(text, () => { void nextTick(fitInput) })
function choose(command) {
  const completed = completeCommand(text.value, command)
  text.value = completed.text
  caret.value = completed.caret
  menuIndex.value = 0
  void nextTick(() => {
    input.value?.focus()
    input.value?.setSelectionRange(completed.caret, completed.caret)
  })
}
function menuKey(event) {
  const count = matches.value.length
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    menuIndex.value = (menuIndex.value + (event.key === 'ArrowDown' ? 1 : count - 1)) % count
  } else if (event.key === 'Tab' && !event.shiftKey) {
    choose(matches.value[menuIndex.value])
  } else if (event.key === 'Enter' && !event.shiftKey) {
    const command = matches.value[menuIndex.value]
    // The highlighted command is already typed out in full: Enter sends it, as in the CLI.
    if (text.value.trim() === '/' + command.name) {
      dismissed.value = text.value.split(/\s/)[0]
      void submit()
    } else choose(command)
  } else if (event.key === 'Escape') {
    dismissed.value = text.value.split(/\s/)[0]
  } else return false
  event.preventDefault()
  return true
}
// Into the draft only: sending still takes Enter or Send.
function acceptSuggestion() {
  text.value = ghost.value
  trackCaret()
  void nextTick(() => { input.value?.focus(); input.value?.setSelectionRange(text.value.length, text.value.length) })
}
function keydown(event) {
  if (ghost.value && !event.isComposing && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey &&
      (event.key === 'ArrowRight' || event.key === 'Tab')) {
    event.preventDefault()
    acceptSuggestion()
    return
  }
  if (!event.isComposing && event.key === 'Escape' && ghost.value) dismissedSuggestion.value = props.suggestion
  if (menuOpen.value && !event.isComposing && menuKey(event)) return
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void submit()
  }
}
function quote(value) {
  text.value += `${text.value ? '\n\n' : ''}${String(value).split('\n').map(line => '> ' + line).join('\n')}\n\n`
  input.value?.focus()
}
function clearError() { error.value = '' }
// The empty field offers conversation mode.
const conversing = computed(() => !!props.conversation && props.conversation !== 'on' && !text.value && !attachmentItems.value.length
  && !dictating.value && accepting.value && !pending.value)
// Conversation mode's words take the same way as typed ones: queue, errors and all. 'draft': something
// was put into the field meanwhile (a quote, a file), so the words join it and a person sends it.
// False: they are in the field, with the reason next to it.
async function sendWords(words) {
  const occupied = !!text.value.trim() || attachmentItems.value.length > 0
  addToDraft(drafts, props.sessionId, words)
  if (occupied) return 'draft'
  return await submit() === true
}
// A restored message can share the draft with later edits. Only act on the preview
// the person reviewed, even if an upload finishes while the dialog is open.
const failedDraft = computed(() => {
  const reason = held.value?.error || error.value
  if (!reason || pending.value || (!held.value && !hasContent.value)) return null
  return {
    reason, text: text.value, attachments: attachmentItems.value.length,
    ready: !dictating.value && attachmentsSettled.value, hasContent: hasContent.value
  }
})
function resolveDraft(preview, discard) {
  if (!preview?.ready || preview !== failedDraft.value) return
  if (!discard) return submit()
  text.value = ''
  attachments.clearReady()
  releaseQueue(props.sessionId)
  clearError()
  void flush()
}
defineExpose({ sendWords, waiting: computed(() => queued.value.length > 0 || pending.value), quote, clearError, failedDraft, resolveDraft })
onBeforeUnmount(() => { generation += 1; leaveAttachments() })
</script>
<template>
  <form v-show="conversation !== 'on'" class="workspace-composer message-composer" @submit.prevent="submit" data-workspace-composer>
    <ol v-if="queued.length" class="composer-queue" tabindex="0" :aria-label="`Queued messages: ${queued.length}`" data-composer-queue>
      <li v-for="item in queued" :key="item.id" data-queued-message>
        <span class="queued-label">{{ held ? 'Queued · waits for the message before it' : 'Queued · will be sent when the agent is ready' }}</span>
        <span class="queued-text">{{ item.text }}<span v-if="item.attachments?.length" class="queued-files"> · {{ item.attachments.length === 1 ? item.attachments[0].name : `${item.attachments.length} files` }}</span></span>
        <button type="button" data-queued-edit :disabled="item === message?.item" @click="editQueued(item)">Edit</button>
        <button type="button" data-queued-withdraw :disabled="item === message?.item" @click="withdraw(item)">Withdraw</button>
      </li>
    </ol>
    <ul v-if="menuOpen" :id="`slash-menu-${sessionId}`" class="slash-menu" role="listbox" aria-label="Slash commands" data-slash-menu>
      <li v-for="(command, i) in matches" :id="`slash-${sessionId}-${i}`" :key="command.name" role="option"
        :aria-selected="i === menuIndex" :class="{ active: i === menuIndex }" data-slash-option
        @mousedown.prevent="choose(command)" @mousemove="menuIndex = i">
        <span class="slash-name">/{{ command.name }}<span v-if="command.argumentHint" class="slash-hint">{{ command.argumentHint }}</span></span>
        <span class="slash-description">{{ command.description }}</span>
        <span v-if="command.source !== 'builtin'" class="slash-source">{{ command.source }}</span>
      </li>
    </ul>
    <div class="composer-card" @dragover.prevent @drop.prevent="addFiles($event.dataTransfer?.files)">
      <ChatAttachments v-if="attachmentItems.length" class="composer-attachments" :items="attachmentItems"
        :retry="attachments.retry" :remove="attachments.remove" />
      <div class="composer-input">
      <!-- The suggestion and its accept button sit inside the empty field (#703). As a hint line under
           the field they moved it 16 px each time a suggestion came or went, and in the control row
           a phone with the microphone left them about 4 px. The field is empty while a suggestion
           shows, so its own width is free at every screen size and with any set of controls. -->
      <div v-if="ghost" class="composer-suggestion">
        <span class="suggestion-text" aria-hidden="true" :title="ghost" data-composer-suggestion>{{ ghost }}</span>
        <!-- A tap is the only way to accept on a touch screen without a keyboard. Out of the tab
             order: from the field, Tab itself accepts. -->
        <button type="button" class="suggestion-accept" tabindex="-1" aria-label="Tab: accept suggestion"
          title="Accept the suggestion into your message (→ or Tab)" data-suggestion-accept
          @mousedown.prevent @click="acceptSuggestion">Tab: accept</button>
      </div>
      <span :id="`suggestion-${sessionId}`" class="visually-hidden">{{ ghost ? `Suggested message: ${ghost}` : '' }}</span>
      <textarea ref="input" v-model="text" :disabled="!accepting || pending" rows="1" aria-label="Message the agent"
        :aria-describedby="ghost ? `suggestion-${sessionId}` : undefined"
        :placeholder="ghost ? '' : phone ? 'Message the agent…' : 'Message to the agent · / for commands'" aria-autocomplete="list" :aria-expanded="menuOpen"
        :aria-controls="menuOpen ? `slash-menu-${sessionId}` : undefined"
        :aria-activedescendant="menuOpen ? `slash-${sessionId}-${menuIndex}` : undefined"
        @keydown="keydown" @input="trackCaret" @click="trackCaret" @keyup="trackCaret" @paste="pasteFiles"></textarea>
      </div>
      <!-- Always mounted (#703): a live region inserted together with its text is often not read. -->
      <span class="visually-hidden" role="status" data-suggestion-status>{{ ghost ? 'Suggestion available: Right Arrow or Tab accepts it.' : '' }}</span>
      <div class="composer-controls">
        <input v-if="attach" ref="fileInput" class="file-input" type="file" multiple
          @change="addFiles($event.target.files); $event.target.value = ''">
        <ComposerIconButton v-if="attach" class="attach" data-composer-attach aria-label="Attach files" title="Attach files — or paste an image"
          :disabled="!canAttach" @click="fileInput?.click()" />
        <!-- The session's own controls (#579): model picker and auto approve, at the place a chat app
             keeps them, so the bar above the conversation no longer needs a second line for them. -->
        <slot name="controls" />
        <!-- No connection text here (#648): cut to "Claude · di…" on a phone it said nothing. The
             session bar's dot carries the state, and the hint under the composer says what to do. -->
        <span class="controls-gap"></span>
        <slot name="model" />
        <VoiceInput v-if="['hub', 'browser'].includes(dictation) && accepting && !pending"
          :key="sessionId + ':' + dictation" :mode="dictation"
          @busy="dictating = $event" @transcript="appendSpeech" />
        <ConversationButton v-if="conversing" :reason="conversation.reason"
          @start="emit('converse')" @refused="emit('converse-refused', $event)" />
        <!-- Stop and Send are marks only, at every width (#665, owner): their words made the row too
             wide for one line. Each keeps its name for a screen reader and as a tooltip. Stop is there
             only while a turn runs (#686). -->
        <ComposerStopButton :working="working && enabled" :disabled="!(working && enabled)" data-composer-stop @click="stop" />
        <!-- One round button for Send and Queue; a queued send carries a small clock, as the queue's
             rows above say "will be sent when the agent is ready". -->
        <ComposerSendButton type="submit" class="send" :queue="!enabled" :aria-label="sendLabel" :title="sendLabel"
          :aria-busy="pending ? 'true' : undefined" data-composer-send
          :disabled="dictating || !accepting || pending || !hasContent || !attachmentsSettled" />
      </div>
    </div>
    <!-- Said in every state of the session: nothing goes out until the person has decided. -->
    <div v-if="held" class="composer-held" data-queue-held>
      <p class="composer-error" role="alert">{{ held.error }} The queued messages wait until you send your draft or continue.</p>
      <button type="button" data-queue-continue :disabled="pending" @click="continueQueue">Continue with the rest</button>
    </div>
    <p v-if="disabledHint" class="composer-hint">{{ disabledHint }}</p>
    <p v-else-if="error" class="composer-error" role="alert">{{ error }}</p>
    <p v-else-if="draftCommand?.effect === 'new-conversation'" class="composer-hint warn" data-slash-warning>
      /{{ draftCommand.name }} switches the agent to another conversation. This view keeps showing the current one;
      follow the agent terminal from there.</p>
    <!-- Only what differs from sending normally gets a line here (#579): the standing explanation
         under every composer cost a line of conversation and said what the placeholder says. -->
    <p v-else-if="!enabled" class="composer-hint">{{ queueable ? 'The agent is starting. Messages are queued and sent once it is ready.'
      : 'Connect to a running interactive session to send a message.' }}</p>
  </form>
</template>
<style scoped>
.workspace-composer { width: 100%; max-width: 904px; margin: 0 auto; padding: 6px 32px 10px; box-sizing: border-box; container-type: inline-size; }
.composer-card { padding: 12px 6px 6px; border-radius: 22px; background: var(--panel-2); }
.composer-input { margin-inline: 14px; }
.composer-input { position: relative; }
/* One line, like the empty field under it: a wrapped suggestion ran over the control row. The
   full text is the title and the field's description, and accepting it puts all of it in. */
.composer-suggestion { position: absolute; inset: 0; z-index: 1; display: flex; align-items: center; gap: var(--composer-gap); pointer-events: none; }
.suggestion-text { flex: 1 1 0; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--muted-3); font: 14px/1.6 var(--ui); }
/* Drawn at the row's control height on a touch screen and at the hit size with a pointer, so it
   fits the one-line field (24 px) without making it taller; the hit area reaches --composer-hit. */
/* Through .composer-input: the composer's shared button rule (style.css) would otherwise keep its
   26 px minimum and make the one-line field taller with a mouse. */
.composer-input .suggestion-accept { position: relative; flex: none; pointer-events: auto; height: min(var(--composer-target), var(--composer-hit)); min-height: 0;
  padding: 0 8px; border: 1px solid var(--border-2); background: var(--panel-2); color: var(--muted); font-size: 11px; white-space: nowrap; }
.composer-input .suggestion-accept::before { content: ''; position: absolute;
  inset: calc((min(var(--composer-target), var(--composer-hit)) - var(--composer-hit)) / 2 - 1px) -1px; }
.suggestion-accept:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
textarea { position: relative; display: block; width: 100%; min-height: 24px; max-height: 240px; resize: none; overflow-y: auto; border: 0; background: transparent; padding: 0; font: 16px/1.5 var(--ui); box-shadow: none; }
textarea:focus { outline: none; }
/* One line high while empty (#665): the placeholder is cut rather than wrapped into a scrolled
   second line. */
textarea:placeholder-shown { overflow-y: hidden; }
textarea::placeholder { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.composer-card:has(textarea:focus-visible) { box-shadow: 0 0 0 2px var(--accent); }
/* The margin above the row leaves room for the controls' hit areas, which on a touch screen reach
   past the drawn row and must not cover the bottom of the text field. */
/* Never a second row (#665), at any width: the model and account chips shrink and truncate
   instead, and both name themselves in full in their title. */
.composer-controls { display: flex; flex-wrap: nowrap; align-items: center; gap: var(--composer-gap);
  margin-top: max(4px, calc((var(--composer-hit) - var(--composer-target)) / 2)); color: var(--muted); font-size: 11px; min-width: 0; }
.composer-controls > .controls-gap { flex: 1 1 0; min-width: 0; }
button { padding: 0 10px; font-size: 12px; border-radius: 8px; }
/* A long queue scrolls in itself: at full height it pushed the field and "Continue with the rest" off a phone. */
.composer-queue { list-style: none; margin: 0 0 8px; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: min(30dvh, 260px); overflow-y: auto; }
.composer-queue li { flex: none; }
.composer-queue li { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border: 1px dashed var(--border-2); border-radius: 12px; background: var(--panel-2); font-size: 12px; }
.file-input { display: none; }
.composer-attachments { margin-bottom: 10px; }
.queued-files { color: var(--muted-3); }
.queued-label { color: var(--muted-3); font-size: 10px; white-space: nowrap; }
.queued-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.slash-menu { list-style: none; margin: 0 0 8px; padding: 6px; max-height: 280px; overflow-y: auto; border: 1px solid var(--border-2); border-radius: 14px; background: var(--panel); box-shadow: 0 6px 24px var(--shadow-md); }
.slash-menu li { display: flex; align-items: baseline; gap: 12px; padding: 6px 10px; border-radius: 9px; cursor: pointer; font-size: 12px; }
.slash-menu li.active { background: var(--panel-2); }
.slash-name { flex-shrink: 0; font-family: var(--mono); color: var(--strong); }
.slash-hint { margin-left: 6px; color: var(--muted-3); }
.slash-description { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
.slash-source { color: var(--muted-3); font-size: 10px; }
.composer-hint.warn { color: var(--warn); }
.composer-hint, .composer-error { margin: 8px 0 0; text-align: center; color: var(--muted-3); font-size: 10px; line-height: 1.5; }
.composer-error { color: var(--danger); }
.composer-held { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px 12px; margin-top: 8px; }
.composer-held .composer-error { margin: 0; font-size: 12px; }
.composer-held button { padding: 0 12px; font-size: 12px; }
@media (pointer: coarse) { .workspace-composer :is(.composer-held, .composer-queue) button { min-width: 44px; min-height: 44px; } }
/* A phone keeps the composer short (#648): one line of input that grows as you type, tighter
   padding and gaps, so the conversation keeps the height and the controls stay 44 px targets. */
@media(max-width: 640px) {
  .workspace-composer { padding-block: 4px 6px; }
  .composer-card { padding: 8px 6px 6px; border-radius: 18px; }
}
/* With a finger the whole field is a 44 px target, one line high. */
@media (pointer: coarse) {
  textarea { min-height: 44px; padding-block: 11px; box-sizing: border-box; }
}
@media(max-width: 640px) { .workspace-composer { padding-inline: 10px; } .composer-queue li { flex-wrap: wrap; } .queued-label { width: 100%; } }
/* Beside a pane: less margin, and the account is named in ⋯, so the model keeps its whole name. */
@container (max-width: 560px) {
  .composer-controls :deep([data-session-account]) { display: none; }
}
/* The account gives way before the model collapses to an empty arrow. */
@container (560px < width <= 700px) {
  .composer-controls:has([data-session-account]) :deep(.model-switch) { max-width: 32%; }
}
@container (max-width: 430px) {
  /* Hidden from sight only: the words stay the toggle's accessible name, and "Auto" stays on the
     chip (#665) — a bare ○ said nothing. */
  .composer-controls :deep(.auto-approve .text) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .composer-controls :deep(.auto-approve .short) { display: inline; }
}
</style>
