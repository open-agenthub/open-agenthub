<script setup>
import ComposerIconButton from './ComposerIconButton.vue'
import ComposerSendButton from './ComposerSendButton.vue'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { workspaceDrafts as drafts, workspaceQueues as queues } from '../../lib/session-drafts.js'
import { completeCommand, leadingCommand, rankCommands, slashQuery } from '../../lib/slash-commands.js'
import { api } from '../../api.js'
import { createAttachmentQueue, terminalSafeFile } from '../../lib/attachments.js'
import VoiceInput from './VoiceInput.vue'
import ChatAttachments from '../ChatAttachments.vue'
// enabled: the agent takes input now. queueable: it will soon — the pod is starting or resuming,
// or the agent socket is not connected yet — so a message is held and sent once enabled (#115).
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
const props = defineProps({ dictation: String, sessionId: String, enabled: Boolean, queueable: Boolean, disabledHint: String, suggestion: String, send: Function, interrupt: Function, loadCommands: Function, attach: Function })
// sent: a message reached the agent's terminal; the view follows it until the agent takes it (#153).
const emit = defineEmits(['sent'])
const text = ref(drafts.get(props.sessionId) || '')
const dismissedSuggestion = ref('')
const ghost = computed(() => props.enabled && !pending.value && !text.value && !attachmentItems.value.length &&
  props.suggestion && props.suggestion !== dismissedSuggestion.value ? props.suggestion : '')
watch(() => props.suggestion, value => { dismissedSuggestion.value = text.value ? value : '' })
watch(text, value => { if (value && props.suggestion) dismissedSuggestion.value = props.suggestion })
const input = ref(null)
const pending = ref(false)
const dictating = ref(false)
function appendSpeech(words) {
  // Preserve edits made during transcription, including a deliberate trailing newline.
  text.value += (/\S$/.test(text.value) ? ' ' : '') + words
  void nextTick(() => {
    input.value?.focus()
    input.value?.setSelectionRange(text.value.length, text.value.length)
  })
}
const error = ref('')
const queued = ref(queues.get(props.sessionId) || [])
const accepting = computed(() => props.enabled || props.queueable)
const sendLabel = computed(() => pending.value ? 'Sending…' : props.enabled ? 'Send' : 'Queue')
const fileInput = ref(null)
const attachmentVersion = ref(0)
let attachments = makeAttachmentQueue(props.sessionId)
const attachmentItems = computed(() => { void attachmentVersion.value; return attachments.items.slice() })
const readyAttachments = computed(() => attachmentItems.value.filter(item => item.state === 'ready'))
const attachmentsSettled = computed(() => attachmentItems.value.every(item => item.state === 'ready'))
const canAttach = computed(() => accepting.value && !!props.attach && !pending.value)
const hasContent = computed(() => !!text.value.trim() || readyAttachments.value.length > 0)
function makeAttachmentQueue(sessionId) {
  return createAttachmentQueue({ sessionId, api, onChange: () => { attachmentVersion.value += 1 } })
}
// What a queued message keeps of an attachment: the stored file, not the upload in progress.
function attachmentRecord(item) {
  return { id: item.id, name: item.name, mimeType: item.mimeType, size: item.size }
}
let generation = 0
let flushing = false
function saveQueue(id = props.sessionId) {
  if (queued.value.length) queues.set(id, queued.value)
  else queues.delete(id)
}
watch(() => props.sessionId, (id, previous) => {
  if (previous) { drafts.set(previous, text.value); saveQueue(previous) }
  generation += 1
  dismissedSuggestion.value = ''
  commands.value = []
  commandsLoadedAt = 0
  text.value = drafts.get(id) || ''
  queued.value = queues.get(id) || []
  // Uploaded files stay in the session's Files; only the rows go.
  void attachments.cancelAll()
  attachments = makeAttachmentQueue(id)
  attachmentVersion.value += 1
  pending.value = false
  error.value = ''
  void flush()
})
// Sends what was queued, oldest first, one at a time: the CLI takes the second message as its
// next prompt only after the first was submitted, and two pastes interleaved in its input box
// would arrive as one garbled turn. An entry leaves the queue only once its send resolved, so
// a reconnect in between retries it rather than losing it — and never sends it twice, because
// a send that failed before writing anything says so (`retryable`). A send that failed after
// it may have reached the terminal goes back to the draft with the reason instead: a person can
// check the terminal, a retry here could not tell whether it would be the second copy.
async function flush() {
  if (flushing || !props.enabled || pending.value || !queued.value.length) return
  flushing = true
  const current = generation
  try {
    while (props.enabled && generation === current && queued.value.length) {
      const [next] = queued.value
      pending.value = true
      try {
        const files = next.attachments || []
        if (files.length) {
          // A failure here wrote nothing, but materializing again would not help a refusal
          // either: the message goes back to the draft with its files and the reason.
          let paths
          try { paths = await props.attach(files.map(file => file.id)) } catch (e) { throw Object.assign(e, { retryable: false }) }
          await props.send(next.text, { paths })
        } else await props.send(next.text)
      } catch (e) {
        if (generation !== current || e?.retryable) return
        queued.value = queued.value.filter(item => item !== next)
        restoreToDraft([next])
        error.value = e?.message || 'Message could not be sent. It is back in your draft.'
        return
      } finally {
        if (generation === current) pending.value = false
      }
      if (generation !== current) return
      queued.value = queued.value.filter(item => item !== next)
      emitSent(next.text, next.attachments || [])
    }
  } finally {
    flushing = false
    if (generation === current) saveQueue()
  }
}
watch(() => props.enabled, enabled => { if (enabled) void flush() })
// A queue kept from an earlier mount of this session may meet an agent that is already up.
void flush()
// The session will not take input after all (it failed to start, or was stopped): what was
// queued goes back into the composer rather than vanishing with the queue.
watch(accepting, (now, before) => {
  if (before && !now && queued.value.length) {
    restoreToDraft(queued.value)
    queued.value = []
    saveQueue()
  }
})
function restoreToDraft(items) {
  const parts = [...items.map(item => item.text), text.value].filter(part => part.trim())
  text.value = parts.join('\n\n')
  const files = items.flatMap(item => item.attachments || [])
  if (files.length) attachments.adopt(files)
}
function withdraw(item) {
  queued.value = queued.value.filter(entry => entry !== item)
  saveQueue()
}
function editQueued(item) {
  withdraw(item)
  restoreToDraft([item])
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
    queued.value = [...queued.value, { id, text: text.value, ...(files.length ? { attachments: files } : {}) }]
    saveQueue()
    text.value = ''
    attachments.clearReady()
    error.value = ''
    return
  }
  const value = text.value
  const current = generation
  pending.value = true
  error.value = ''
  try {
    if (files.length) await props.send(value, { paths: await props.attach(files.map(file => file.id)) })
    else await props.send(value)
    emitSent(value, files)
    if (generation === current && text.value === value) text.value = ''
    if (generation === current) attachments.clearReady()
  } catch (e) {
    if (generation === current) error.value = e.message || (files.length
      ? 'Message could not be sent. Your draft and attachments are still here.'
      : 'Message could not be sent. Your draft is still here.')
  }
  finally { if (generation === current) pending.value = false }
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
function keydown(event) {
  if (ghost.value && !event.isComposing && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey &&
      (event.key === 'ArrowRight' || event.key === 'Tab')) {
    event.preventDefault()
    text.value = ghost.value
    trackCaret()
    void nextTick(() => input.value?.setSelectionRange(text.value.length, text.value.length))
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
defineExpose({ quote, clearError })
onBeforeUnmount(() => { drafts.set(props.sessionId, text.value); saveQueue(); generation += 1; void attachments.cancelAll() })
</script>
<template>
  <form class="workspace-composer message-composer" @submit.prevent="submit" data-workspace-composer>
    <ol v-if="queued.length" class="composer-queue" aria-label="Queued messages" data-composer-queue>
      <li v-for="item in queued" :key="item.id" data-queued-message>
        <span class="queued-label">Queued · will be sent when the agent is ready</span>
        <span class="queued-text">{{ item.text }}<span v-if="item.attachments?.length" class="queued-files"> · {{ item.attachments.length === 1 ? item.attachments[0].name : `${item.attachments.length} files` }}</span></span>
        <button type="button" data-queued-edit @click="editQueued(item)">Edit</button>
        <button type="button" data-queued-withdraw @click="withdraw(item)">Withdraw</button>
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
      <span v-if="ghost" class="composer-ghost" aria-hidden="true" data-composer-suggestion>{{ ghost }}</span>
      <textarea ref="input" v-model="text" :disabled="!accepting || pending" rows="1" aria-label="Message the agent"
        :placeholder="ghost ? '' : phone ? 'Message the agent…' : 'Give your agent a task… / for commands · Shift+Enter for a new line'" aria-autocomplete="list" :aria-expanded="menuOpen"
        :aria-controls="menuOpen ? `slash-menu-${sessionId}` : undefined"
        :aria-activedescendant="menuOpen ? `slash-${sessionId}-${menuIndex}` : undefined"
        @keydown="keydown" @input="trackCaret" @click="trackCaret" @keyup="trackCaret" @paste="pasteFiles"></textarea>
      </div>
      <span v-if="ghost" class="suggestion-hint" role="status">→ or Tab to accept suggestion</span>
      <div class="composer-controls">
        <input v-if="attach" ref="fileInput" class="file-input" type="file" multiple
          @change="addFiles($event.target.files); $event.target.value = ''">
        <ComposerIconButton v-if="attach" class="attach" data-composer-attach aria-label="Attach files" title="Attach files — or paste an image"
          :disabled="!canAttach" @click="fileInput?.click()" />
        <VoiceInput v-if="['hub', 'browser'].includes(dictation) && accepting && !pending"
          :key="sessionId + ':' + dictation" :mode="dictation"
          @busy="dictating = $event" @transcript="appendSpeech" />
        <!-- The session's own controls (#579): model picker and auto approve, at the place a chat app
             keeps them, so the bar above the conversation no longer needs a second line for them. -->
        <slot name="controls" />
        <!-- No connection text here (#648): cut to "Claude · di…" on a phone it said nothing. The
             session bar's dot carries the state, and the hint under the composer says what to do. -->
        <span class="controls-gap"></span>
        <!-- Stop and Send are marks only, at every width (#665, owner): their words made the row too
             wide for one line. Each keeps its name for a screen reader and as a tooltip. Stop keeps a
             border while it can act (council S12): a bare grey square read as an empty checkbox. -->
        <button type="button" class="stop" :disabled="!enabled || pending" aria-label="Stop the agent" title="Stop the agent" data-composer-stop @click="stop">
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="3" fill="currentColor" /></svg>
        </button>
        <!-- One round button for Send and Queue; a queued send carries a small clock, as the queue's
             rows above say "will be sent when the agent is ready". -->
        <ComposerSendButton type="submit" class="send" :queue="!enabled" :aria-label="sendLabel" :title="sendLabel"
          :aria-busy="pending ? 'true' : undefined" data-composer-send
          :disabled="dictating || !accepting || pending || !hasContent || !attachmentsSettled" />
      </div>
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
.composer-card { padding: 8px 10px 6px; border: 1px solid var(--border-2); border-radius: 18px; background: var(--panel); box-shadow: 0 6px 24px var(--shadow-sm); }
.composer-input { position: relative; }
.composer-ghost { position: absolute; inset: 0; pointer-events: none; color: var(--muted-3); white-space: pre-wrap; overflow-wrap: break-word; font: 14px/1.6 var(--ui); }
.suggestion-hint { color: var(--muted-3); font-size: 10px; }
textarea { position: relative; display: block; width: 100%; min-height: 24px; max-height: 240px; resize: none; overflow-y: auto; border: 0; background: transparent; padding: 0; font: 14px/1.6 var(--ui); box-shadow: none; }
textarea:focus { outline: none; }
/* One line high while empty (#665): the placeholder is cut rather than wrapped into a scrolled
   second line. */
textarea:placeholder-shown { overflow-y: hidden; }
textarea::placeholder { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.composer-card:focus-within { border-color: var(--accent); }
/* The margin above the row leaves room for the controls' hit areas, which on a touch screen reach
   past the drawn row and must not cover the bottom of the text field. */
/* Never a second row (#665), at any width: the model and account chips shrink and truncate
   instead, and both name themselves in full in their title. */
.composer-controls { display: flex; flex-wrap: nowrap; align-items: center; gap: var(--composer-gap);
  margin-top: max(4px, calc((var(--composer-hit) - var(--composer-target)) / 2)); color: var(--muted); font-size: 11px; min-width: 0; }
.composer-controls > .controls-gap { flex: 1 1 0; min-width: 0; }
.composer-controls :deep(.model-switch) { min-width: 0; flex: 0 1 auto; }
/* Every chip in the row is drawn at the shared height (#665); the read-only ones are spans and get
   it here, the buttons from the shared rule in style.css. */
.composer-controls :deep(:is(.model-switch .chip, .auto-approve .badge, [data-session-account])) {
  min-height: var(--composer-target); box-sizing: border-box; padding-block: 0; }
.composer-controls :deep(.model-switch .chip) { max-width: 100%; min-width: var(--composer-target); padding-inline: 8px; }
button { padding: 0 10px; font-size: 12px; border-radius: 8px; }
.stop { display: inline-flex; align-items: center; justify-content: center; padding: 0; }
.stop:disabled { border-color: transparent; background: none; color: var(--muted-3); }
.composer-queue { list-style: none; margin: 0 0 8px; padding: 0; display: flex; flex-direction: column; gap: 6px; }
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
/* A phone keeps the composer short (#648): one line of input that grows as you type, tighter
   padding and gaps, so the conversation keeps the height and the controls stay 44 px targets. */
@media(max-width: 640px) {
  .workspace-composer { padding-block: 4px 6px; }
  .composer-card { padding: 6px 8px; border-radius: 14px; }
  /* "Auto" instead of "Auto-approve" on a phone (#648): the full words stay the accessible name
     and the title; only their width goes. */
  .composer-controls :deep(.auto-approve .text) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .composer-controls :deep(.auto-approve .badge) { justify-content: center; }
  .composer-controls :deep(.auto-approve .short) { display: inline; }
  /* The account is in the ⋯ menu (switch) and its details (billing); here it cost the model chip
     its name ("CLI defa…", council S5). */
  .composer-controls :deep([data-session-account]) { display: none; }
}
/* With a finger the whole field is a 44 px target, one line high. */
@media (pointer: coarse) {
  textarea { min-height: 44px; padding-block: 11px; box-sizing: border-box; }
}
@media(max-width: 640px) { .workspace-composer { padding-inline: 10px; } .composer-queue li { flex-wrap: wrap; } .queued-label { width: 100%; } }
/* The account gives way before the model collapses to an empty arrow. */
@container (max-width: 700px) {
  .composer-controls:has([data-session-account]) :deep(.model-switch) { max-width: 32%; }
}
@container (max-width: 520px) {
  .composer-controls :deep(.model-switch .chip .label) { display: none; }
  /* Hidden from sight only: the words stay the toggle's accessible name, and "Auto" stays on the
     chip (#665) — a bare ○ said nothing. */
  .composer-controls :deep(.auto-approve .text) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .composer-controls :deep(.auto-approve .short) { display: inline; }
}
</style>
