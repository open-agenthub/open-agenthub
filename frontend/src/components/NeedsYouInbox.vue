<script setup>
// The questions on the Inbox page (#613, #783, docs/needs-you-inbox.md): decision requests, tool
// approvals and open CLI questions of every session the person can act on, each answerable where
// it is listed. Finished turns and failures have their own lists (HomeView.vue). App.vue polls the data and passes it
// in, so the sidebar count and this list never disagree; an answer asks it to poll again at once.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../api.js'
import { age, deadlineLabel, inboxKey } from '../lib/needs-you.js'
import { blockingItems } from '../lib/inbox.js'
import { permissionTitle } from '../lib/permissions.js'
import { visibleText } from '../lib/visible-text.js'
import { vScrollStop } from '../lib/scroll-stop.js'
import DecisionAnswer from './DecisionAnswer.vue'

const props = defineProps({
  sessions: { type: Array, default: () => [] },
  needsYou: { type: Object, default: () => ({ decisions: [], approvals: [] }) }
})
const emit = defineEmits(['select', 'changed'])

// Items answered here leave the list at once, before the next poll confirms it.
const answered = ref(new Set())
const items = computed(() => blockingItems({ sessions: props.sessions, ...props.needsYou })
  .filter(item => !answered.value.has(item.key)))
// The card the keys act on, by key: the list reorders and grows with every poll, and an index then
// points at another card than the one with the ring.
const selectedKey = ref('')
const selectedItem = computed(() => items.value.find(item => item.key === selectedKey.value) || null)
let movedOn = 0
const SETTLE_MS = 600
const said = ref('')
const answers = new Map()
const busy = ref('')
const errors = ref({})
const now = ref(Date.now())
const root = ref(null)
let clock

// A selected card that went away by itself (answered elsewhere) leaves nothing selected: the next key
// was meant for it, not for whatever took its place.
watch(items, (list, before) => {
  if (!before?.length) {
    selectedKey.value = list[0]?.key || ''
    // Arrived on the open, empty page, which selects and focuses it by itself: a key already on its way
    // was not meant for it.
    if (before) movedOn = Date.now()
  }
  else if (!list.some(item => item.key === selectedKey.value)) selectedKey.value = ''
}, { immediate: true })

function done(item) {
  const at = items.value.findIndex(other => other.key === item.key)
  const next = items.value[at + 1] || items.value[at - 1]
  if (selectedKey.value === item.key) { selectedKey.value = next?.key || ''; movedOn = Date.now() }
  answered.value = new Set([...answered.value, item.key])
  said.value = `Answer sent to ${item.sessionTitle}.`
  emit('changed')
}

async function act(item, run) {
  if (busy.value) return
  // Read before the controls are disabled: a browser drops the focus of a button at that moment, and
  // afterwards nothing says where the person was.
  const from = root.value?.contains(document.activeElement) ? document.activeElement : null
  busy.value = item.key
  said.value = ''
  errors.value = { ...errors.value, [item.key]: '' }
  try {
    await run()
    done(item)
  } catch (e) {
    // Answered in another tab, a chat app or by a collaborator: the list catches up.
    const message = e.status === 409 ? 'Already answered elsewhere.' : e.status === 403 ? 'You can view this but not answer it.' : String(e.message || e)
    errors.value = { ...errors.value, [item.key]: message }
    if (e.status === 409) done(item)
  } finally {
    busy.value = ''
    await nextTick()
    // Not if the person has gone somewhere else meanwhile. A refused answer goes back to its button.
    if (from && (!document.activeElement || document.activeElement === document.body)) {
      const target = from.isConnected && from !== root.value ? from : root.value || document.querySelector('[data-inbox-headline]')
      target?.focus({ preventScroll: true })
    }
  }
}

const answerDecision = (item, body) => act(item, () => api.answerDecision(item.id, body))
const decideApproval = (item, decision) => act(item, () => api.decidePermission(item.sessionId, item.id, decision))

function keepAnswer(key, component) { if (component) answers.set(key, component); else answers.delete(key) }

function onKey(event) {
  // Only while the list itself has the focus, which is when the ring shows. On a button Enter and
  // Space are the button's own: handled here as well, they opened a session instead of answering.
  if (event.target !== root.value || event.repeat || busy.value) return
  runShortcut(event)
}

function runShortcut(event) {
  const item = selectedItem.value
  const action = inboxKey(event, item)
  if (!action || (!item && !action.move)) return
  event.preventDefault()
  // A second press meant for the card just answered must not answer the one that followed.
  if (!action.move && Date.now() - movedOn < SETTLE_MS) return
  if (action.move) {
    const at = items.value.findIndex(other => other.key === selectedKey.value)
    selectedKey.value = items.value[at < 0 ? 0 : Math.min(items.value.length - 1, Math.max(0, at + action.move))]?.key || ''
    movedOn = 0
    nextTick(() => root.value?.querySelector('[data-inbox-selected="true"]')?.scrollIntoView?.({ block: 'nearest' }))
  } else if (action.open) emit('select', item.sessionId)
  else if (action.approval) decideApproval(item, action.approval)
  else if (action.option !== undefined) answerDecision(item, { option: action.option })
  else if (action.text) answers.get(item.key)?.focusText()
}

// A question can arrive after the person has already reached another control.
watch(root, (list, _, onCleanup) => {
  if (!list || document.activeElement !== document.body) return
  if (!window.matchMedia?.('(pointer: coarse)').matches) {
    list.focus({ preventScroll: true })
    return
  }

  // Let Tab follow the page order. A first movement key can navigate immediately,
  // but never answer a question before the person has seen the selection.
  function firstKey(event) {
    if (event.target !== document.body || event.defaultPrevented || event.repeat || event.isComposing ||
        event.metaKey || event.ctrlKey || event.altKey || ['Tab', 'Shift'].includes(event.key)) return
    list.focus({ preventScroll: true })
    if (!busy.value && inboxKey(event, selectedItem.value)?.move) runShortcut(event)
  }
  function stop() {
    document.removeEventListener('keydown', firstKey)
    document.removeEventListener('focusin', stop)
  }
  document.addEventListener('keydown', firstKey)
  document.addEventListener('focusin', stop)
  onCleanup(stop)
}, { flush: 'post' })

onMounted(() => {
  clock = setInterval(() => { now.value = Date.now() }, 30_000)
})
onBeforeUnmount(() => clearInterval(clock))
</script>

<template>
  <p class="said" role="status" data-inbox-said>{{ said }}</p>
  <div v-if="items.length" ref="root" class="inbox" tabindex="0" data-needs-you
    aria-label="Questions from your agents" @keydown="onKey">
      <!-- The card with the focus is the selected one, its text to scroll included: back on the list the keys
           go on from there, and not from a card passed on the way. -->
      <article v-for="item in items" :key="item.key" class="card" :class="[`card-${item.kind}`, { selected: item.key === selectedKey }]"
        :data-inbox-item="item.key" :data-inbox-selected="item.key === selectedKey" @click="selectedKey = item.key" @focusin="selectedKey = item.key">
        <div class="meta">
          <button class="link session" type="button" :data-inbox-open="item.key" :title="`Open ${item.sessionTitle}`" @click.stop="emit('select', item.sessionId)">{{ item.sessionTitle }}</button>
          <span v-if="item.urgency === 'high' && item.kind === 'decision'" class="urgent">urgent</span>
          <span v-if="item.sharedBy !== undefined" class="shared">shared by {{ item.sharedBy }}</span>
          <span class="age" :title="item.createdAt">{{ age(item.createdAt, now) }}{{ item.createdAt && age(item.createdAt, now) !== 'just now' ? ' ago' : '' }}</span>
        </div>

        <template v-if="item.kind === 'decision'">
          <div class="question" data-inbox-question>{{ item.question }}</div>
          <div v-if="item.context" v-scroll-stop class="context">{{ item.context }}</div>
          <div v-if="item.deadlineAt" class="deadline">{{ deadlineLabel(item.deadlineAt, now) }}</div>
          <DecisionAnswer v-if="item.canAnswer" :ref="component => keepAnswer(item.key, component)" class="actions" :question="item.question" :options="item.options"
            :allow-text="item.allowText" :busy="!!busy" shortcuts @answer="body => answerDecision(item, body)" @leave="root?.focus({ preventScroll: true })" />
          <div v-else class="view-only">You can see this request; the owner or a collaborator answers it.</div>
        </template>

        <template v-else-if="item.kind === 'approval'">
          <div class="question">{{ permissionTitle(item.tool) }}</div>
          <pre v-if="item.summary" v-scroll-stop class="summary">{{ visibleText(item.summary) }}</pre>
          <div class="actions answer-controls">
            <button type="button" class="primary" :disabled="!!busy" data-inbox-allow @click.stop="decideApproval(item, 'allow')"><kbd>a</kbd>Allow once</button>
            <button type="button" :disabled="!!busy" data-inbox-always @click.stop="decideApproval(item, 'allowAlways')"><kbd>A</kbd>Always allow this tool</button>
            <button type="button" class="danger" :disabled="!!busy" data-inbox-deny @click.stop="decideApproval(item, 'deny')"><kbd>d</kbd>Don’t allow</button>
          </div>
        </template>

        <template v-else>
          <div class="question">
            <template v-if="item.question">{{ item.question }}</template><template v-else>The agent asks you to choose.</template>
          </div>
          <div class="actions answer-controls"><button type="button" class="primary" @click.stop="emit('select', item.sessionId)"><kbd>o</kbd>Open and answer</button></div>
        </template>
        <p v-if="errors[item.key]" class="err" role="alert">{{ errors[item.key] }}</p>
      </article>
      <div class="hint" aria-hidden="true">j/k move · 1–9 choose · t type · a allow · A always · d don’t allow · o open</div>
  </div>
</template>

<style scoped>
.inbox { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; outline: none; }
.card { --ask-button: var(--text); --on-ask-button: var(--ask); display: flex; flex-direction: column; gap: 12px; min-width: 0; box-sizing: border-box; padding: 24px; border: 0; border-radius: var(--radius-xl); background: var(--ask); color: var(--text); }
/* While the list has the focus its keys act on the selected card, so the ring marks that card and the
   keys show on its buttons: by :focus, since a click on a card gives the list the focus without
   :focus-visible and the keys then worked unseen. They must not take part in the layout: hints that
   vanished on a mouse press moved the buttons before the release, and the click was lost. */
.said { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.inbox:focus .card.selected { outline: 3px solid var(--accent); outline-offset: 2px; }
.card :deep(kbd) { position: absolute; top: -9px; left: 10px; min-width: 18px; box-sizing: border-box; padding: 0 4px; border: 0; border-radius: 5px; opacity: 1; background: var(--accent); color: var(--on-accent); font: 700 11px/18px var(--mono); text-align: center; pointer-events: none; visibility: hidden; }
.inbox:focus .card.selected :deep(kbd) { visibility: visible; }
.hint { grid-column: 1 / -1; margin-top: -8px; font-size: 13px; color: var(--muted); visibility: hidden; }
.inbox:focus .hint { visibility: visible; }
@media (pointer: coarse) { .card :deep(kbd), .hint { display: none; } }
.meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; font-size: 14px; }
.urgent { padding: 0 8px; border-radius: 6px; background: var(--ask-strong); color: var(--on-ask-strong); font-weight: 700; }
.link.session { min-width: 24px; min-height: 24px; padding: 0; border: 0; background: none; color: var(--text); font-size: 14px; font-weight: 600; text-align: left; overflow-wrap: anywhere; }
.link.session:hover { text-decoration: underline; }
.age { margin-left: auto; }
.question { font-family: var(--display); font-size: 24px; font-weight: 600; line-height: 1.2; letter-spacing: -.01em; overflow-wrap: anywhere; }
.context { white-space: pre-wrap; font-size: 16px; max-height: 9.5em; overflow-y: auto; overflow-wrap: anywhere; }
/* Around the box: it has no padding, so a ring inside ran through the first letters. */
:is(.context, .summary):focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
.deadline, .view-only { font-size: 14px; }
.summary { margin: 0; max-height: 8em; overflow-y: auto; padding: 10px 12px; border-radius: 10px; background: var(--bg); font: 13px/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.actions { margin-top: auto; padding-top: 4px; gap: 8px; }
.actions :deep(button) { min-height: 46px; padding: 0 18px; border: 2px solid var(--ask-button); border-radius: 12px; background: transparent; color: var(--ask-button); font-size: 16px; font-weight: 600; }
.actions :deep(button:hover) { background: color-mix(in srgb, var(--ask-button) 10%, transparent); color: var(--ask-button); border-color: var(--ask-button); }
.actions :deep(button.primary), .actions :deep(button.primary:hover) { background: var(--ask-button); color: var(--on-ask-button); font-weight: 600; }
/* The person's own words get a line of their own: beside three options the field was a few letters wide. */
.actions :deep(form) { flex: 1 1 100%; gap: 8px; }
.actions :deep(textarea) { min-height: 46px; padding: 11px 14px; font-size: 16px; line-height: 1.4; background: var(--bg); }
.actions :deep(.limit) { font-size: 14px; }
/* A question gets the page's width: in cards side by side its context was a small box to scroll, next to
   empty space (#826). Something very long still ends within a screen, so that its answers stay near. */
@media (min-width: 761px) { .context, .summary { max-height: 50vh; } }
.err { margin: 0; color: var(--danger); font-size: 14px; }
/* The session's name opens it, so it is a full target for a finger; the margin keeps the drawn line where it was. */
@media (pointer: coarse), (max-width: 760px) { .link.session { min-height: 44px; min-width: 44px; margin-block: -10px; } }
@media (max-width: 560px) { .actions :deep(textarea) { padding-inline: 9px; } .actions :deep(form button) { padding-inline: 14px; } .card { padding: 18px; } .question { font-size: 21px; } }
</style>
