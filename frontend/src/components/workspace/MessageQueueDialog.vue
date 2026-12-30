<script setup>
import { nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { fullMessageTime, shortMessageTime } from '../../lib/message-time.js'
import { trapKeydown } from '../../lib/focus-trap.js'
import PendingActions from './PendingActions.vue'

const props = defineProps({ items: Array, count: Number, offset: Number, total: Number, pageSize: Number, phase: String, working: Boolean, loading: Boolean, error: String, owner: Boolean })
const emit = defineEmits(['close', 'send', 'page', 'resolve-draft'])
const dialog = ref(null)
const closeButton = ref(null)
const expanded = ref(new Set())
const delivered = ref('')
const confirming = shallowRef(null)
onMounted(() => dialog.value.showModal())
function close() {
  dialog.value.close()
  emit('close')
}
function long(text) { return text.length > 120 || text.split('\n').length > 3 }
function reason(item) {
  if (item.kind === 'sending') return 'Sending…'
  if (item.kind === 'failed') return item.draft.reason
  if (item.held) return 'Waits because the message before it was not sent'
  if (props.phase === 'Pending') return 'Waits until the session has started'
  if (props.phase !== 'Running') return props.phase === 'Paused' ? 'Waits until the session is resumed' : 'Waits until the session has started'
  if (item.kind === 'queued') return 'Waiting for a connection'
  if (item.inbox) return 'Waiting for the agent to check its inbox'
  if (props.working) return 'Waits until the agent finishes its turn'
  return item.kind === 'sent' ? 'Waiting in the agent’s input queue' : 'Waiting for the agent to check its inbox'
}
watch([() => props.items, () => props.offset], async ([items, offset], [before, previous]) => {
  if (offset !== previous) {
    delivered.value = ''
    return
  }
  const keys = new Set(items.map(item => item.key))
  const removed = before.filter(item => !keys.has(item.key) && (item.kind === 'sent' || item.kind === 'fleet'))
  if (!removed.length) return
  delivered.value = removed.length === 1 ? 'One message was delivered.' : `${removed.length} messages were delivered.`
  await nextTick()
  if (!dialog.value?.contains(document.activeElement)) closeButton.value?.focus()
})
</script>

<template>
  <dialog ref="dialog" aria-labelledby="queue-title" data-queue-dialog @cancel.prevent="close"
    @keydown="trapKeydown($event, dialog, close)" @pointerdown.stop>
    <header>
      <h3 id="queue-title">Message queue ({{ count }})</h3>
      <button ref="closeButton" type="button" class="ghost" aria-label="Close message queue" autofocus @click="close">✕</button>
    </header>
    <p v-if="items.some(item => item.sendNow)">Send now adds the message to the current work. Interrupt and send stops that work first.</p>
    <p v-if="!owner">Only messages queued in this browser are shown.</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="loading">Checking for messages…</p>
    <p role="status">{{ delivered }}</p>
    <p v-if="!items.length && !loading && !error" data-queue-empty>No messages are waiting.</p>
    <ol v-if="items.length" :key="offset">
      <li v-for="item in items" :key="item.key" class="card" data-queue-item>
        <header><strong>{{ item.label }}</strong>
          <time v-if="item.at" :datetime="item.at" :title="fullMessageTime(item.at)">{{ shortMessageTime(item.at) }}</time>
        </header>
        <p>{{ reason(item) }}<span v-if="item.attachments"> · {{ item.attachments }} {{ item.attachments === 1 ? 'attachment' : 'attachments' }}</span></p>
        <div class="body" :class="{ clamped: item.kind !== 'sending' && long(item.text) && !expanded.has(item.key) }">{{ item.text }}</div>
        <button v-if="item.kind !== 'sending' && long(item.text)" class="ghost" type="button"
          :aria-expanded="expanded.has(item.key)" @click="expanded.has(item.key) ? expanded.delete(item.key) : expanded.add(item.key)">
          {{ expanded.has(item.key) ? 'Show less' : 'Show more' }}
        </button>
        <div v-if="item.draft" class="recovery">
          <template v-if="confirming === item.draft">
            <p>Discard the entire current draft, including edits and attachments, and continue the queue?</p>
            <button type="button" @click="confirming = null">Cancel</button>
            <button type="button" @click="emit('resolve-draft', item.draft, true)">Discard draft</button>
          </template>
          <template v-else>
            <p>Check whether it arrived before sending the current draft again.</p>
            <button type="button" :disabled="!item.retry" @click="emit('resolve-draft', item.draft, false)">Send again</button>
            <button type="button" :disabled="!item.draft.ready" @click="confirming = item.draft">Discard</button>
          </template>
        </div>
        <PendingActions :entry="item" @send="emit('send', item.key, $event)" />
      </li>
    </ol>
    <footer v-if="offset || total > pageSize">
      <button type="button" :disabled="!offset" @click="emit('page', offset - pageSize)">Previous</button>
      <span>{{ offset + 1 }}–{{ Math.min(offset + pageSize, total) }} of {{ total }} hub messages</span>
      <button type="button" :disabled="offset + pageSize >= total" @click="emit('page', offset + pageSize)">Next</button>
    </footer>
  </dialog>
</template>

<style scoped>
dialog { width: min(520px, calc(100vw - 32px)); max-height: 85dvh; padding: 16px; color: var(--text); background: var(--panel); border: 1px solid var(--border-2); border-radius: var(--radius-lg); }
dialog[open] { display: flex; flex-direction: column; gap: 12px; }
dialog::backdrop { background: var(--overlay); }
header, footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
h3, p, ol { margin: 0; }
p, time { color: var(--muted); font-size: 13px; }
p:empty { display: none; }
time { flex-shrink: 0; }
.recovery { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.recovery p { width: 100%; }
dialog > :not(ol) { flex-shrink: 0; }
ol { min-height: 0; list-style: none; padding: 0; overflow-y: auto; overscroll-behavior: contain; }
li { padding: 12px; background: var(--panel-2); overflow-wrap: anywhere; }
li + li { margin-top: 12px; }
.body { margin-top: 8px; white-space: pre-wrap; }
.clamped { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
button { min-height: var(--composer-hit); min-width: var(--composer-hit); }
</style>
