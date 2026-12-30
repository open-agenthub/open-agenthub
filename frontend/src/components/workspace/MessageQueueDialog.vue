<script setup>
import { nextTick, onMounted, ref, watch } from 'vue'
import { fullMessageTime, shortMessageTime } from '../../lib/message-time.js'
import { trapKeydown } from '../../lib/focus-trap.js'
import PendingActions from './PendingActions.vue'

const props = defineProps({ items: Array, phase: String, working: Boolean, loading: Boolean, error: String, owner: Boolean })
const emit = defineEmits(['close', 'send'])
const dialog = ref(null)
const closeButton = ref(null)
const expanded = ref(new Set())
const delivered = ref('')
onMounted(() => dialog.value.showModal())
function close() {
  dialog.value.close()
  emit('close')
}
function reason(item) {
  if (props.phase === 'Pending') return 'Session is starting'
  if (props.phase !== 'Running') return props.phase === 'Paused' ? 'Session is paused' : 'Session is stopped'
  if (item.kind === 'queued') return 'Waiting for a connection'
  if (props.working) return 'Agent is working'
  return item.kind === 'sent' ? 'Waiting in the agent’s input queue' : 'Waiting for the agent to check its inbox'
}
watch(() => props.items, async (items, before) => {
  const keys = new Set(items.map(item => item.key))
  const removed = before.filter(item => !keys.has(item.key) && item.kind !== 'queued')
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
      <h3 id="queue-title">Message queue ({{ items.length }})</h3>
      <button ref="closeButton" type="button" class="ghost" aria-label="Close message queue" autofocus @click="close">✕</button>
    </header>
    <p v-if="!owner">Only messages queued in this browser are shown.</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="loading">Checking for messages…</p>
    <p role="status">{{ delivered }}</p>
    <p v-if="!items.length && !loading && !error" data-queue-empty>No messages are waiting.</p>
    <ol v-if="items.length">
      <li v-for="item in items" :key="item.key" class="card" data-queue-item>
        <header><strong>{{ item.label }}</strong>
          <time v-if="item.at" :datetime="item.at" :title="fullMessageTime(item.at)">{{ shortMessageTime(item.at) }}</time>
        </header>
        <p>{{ reason(item) }}</p>
        <div class="body" :class="{ clamped: !expanded.has(item.key) }">{{ item.text }}</div>
        <button v-if="item.text.length > 120 || item.text.split('\n').length > 3" class="ghost" type="button"
          :aria-expanded="expanded.has(item.key)" @click="expanded.has(item.key) ? expanded.delete(item.key) : expanded.add(item.key)">
          {{ expanded.has(item.key) ? 'Show less' : 'Show more' }}
        </button>
        <PendingActions :entry="item" @send="emit('send', item.key, $event)" />
      </li>
    </ol>
  </dialog>
</template>

<style scoped>
dialog { width: min(520px, calc(100vw - 32px)); max-height: 85dvh; padding: 16px; color: var(--text); background: var(--panel); border: 1px solid var(--border-2); border-radius: var(--radius-lg); }
dialog[open] { display: flex; flex-direction: column; gap: 12px; }
dialog::backdrop { background: var(--overlay); }
header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
h3, p, ol { margin: 0; }
p, time { color: var(--muted); font-size: 13px; }
p:empty { display: none; }
time { flex-shrink: 0; }
ol { list-style: none; padding: 0; overflow-y: auto; overscroll-behavior: contain; }
li { padding: 12px; background: var(--panel-2); overflow-wrap: anywhere; }
li + li { margin-top: 12px; }
.body { margin-top: 8px; white-space: pre-wrap; }
.clamped { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
button { min-height: var(--composer-hit); min-width: var(--composer-hit); }
</style>
