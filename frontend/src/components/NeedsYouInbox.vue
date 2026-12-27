<script setup>
// The "Needs you" inbox on Home (#613, docs/needs-you-inbox.md): decision requests, tool
// approvals, open CLI questions, agents waiting for a reply and failed sessions of every session
// the person can act on, each answerable where it is listed. App.vue polls the data and passes it
// in, so the sidebar count and this list never disagree; an answer asks it to poll again at once.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../api.js'
import { age, deadlineLabel, inboxItems, inboxKey } from '../lib/needs-you.js'
import { permissionTitle } from '../lib/permissions.js'
import DecisionAnswer from './DecisionAnswer.vue'

const props = defineProps({
  sessions: { type: Array, default: () => [] },
  needsYou: { type: Object, default: () => ({ decisions: [], approvals: [] }) }
})
const emit = defineEmits(['select', 'changed', 'new'])

// Items answered here leave the list at once, before the next poll confirms it.
const answered = ref(new Set())
const items = computed(() => inboxItems({ sessions: props.sessions, ...props.needsYou })
  .filter(item => !answered.value.has(item.key)))
// By key, not by position: a poll can put another request where the selected one was, and the next
// key press would answer that one.
const selected = ref('')
let position = 0
// An item that takes over the selection by itself ignores the answer keys for a moment: the key on its
// way was meant for the one before, and "a" would allow a tool call nobody has read.
const TAKEOVER_MS = 600
let takenOver = 0
const answers = new Map()
const busy = ref('')
const errors = ref({})
const now = ref(Date.now())
const root = ref(null)
let clock

watch(items, (list, before) => {
  const index = list.findIndex(item => item.key === selected.value)
  if (index >= 0) position = index
  // Answered here, or the list was empty: the next item takes over. One that went by itself was
  // answered elsewhere, and leaves nothing selected until the person chooses again.
  else if (!before?.length || answered.value.has(selected.value)) {
    if (before) takenOver = Date.now()
    select(Math.max(0, Math.min(position, list.length - 1)))
  } else selected.value = ''
}, { immediate: true })

function select(index) {
  position = index
  selected.value = items.value[index]?.key || ''
}

function done(item) {
  answered.value = new Set([...answered.value, item.key])
  emit('changed')
}

async function act(item, run) {
  busy.value = item.key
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
  }
}

const answerDecision = (item, body) => act(item, () => api.answerDecision(item.id, body))
const decideApproval = (item, decision) => act(item, () => api.decidePermission(item.sessionId, item.id, decision))

function keepAnswer(key, component) {
  if (component) answers.set(key, component)
  else answers.delete(key)
}

function onKey(event) {
  // Only with the list itself focused. In a field the keys are text, and on a button they would reach
  // the selected item, which need not be the one the button belongs to.
  if (event.target !== root.value) return
  const item = items.value.find(entry => entry.key === selected.value)
  const action = inboxKey(event, item)
  // A held key may scroll through the list, but not answer one item after another.
  if (!action || (!action.move && (event.repeat || !item))) return
  const decides = action.approval || action.option !== undefined
  if (decides && (busy.value || Date.now() - takenOver < TAKEOVER_MS)) return
  event.preventDefault()
  if (action.move) {
    select(Math.min(items.value.length - 1, Math.max(0, position + (selected.value || action.move < 0 ? action.move : 0))))
    nextTick(() => root.value?.querySelector('[data-inbox-selected="true"]')?.scrollIntoView?.({ block: 'nearest' }))
  } else if (action.open) emit('select', item.sessionId)
  else if (action.approval) decideApproval(item, action.approval)
  else if (action.option !== undefined) answerDecision(item, { option: action.option })
  else if (action.text) answers.get(item.key)?.focusText()
}

const kindLabel = { decision: 'Decision', approval: 'Approval', question: 'Question', failure: 'Failed', waiting: 'Waiting' }

onMounted(() => {
  clock = setInterval(() => { now.value = Date.now() }, 30_000)
  // Focus follows a deep link (/s/<id>?decision=<id>) or nothing; on Home the list takes the
  // keyboard as soon as it is there, which is what j/k and the number keys are for.
  root.value?.focus({ preventScroll: true })
})
onBeforeUnmount(() => clearInterval(clock))
</script>

<template>
  <div ref="root" class="inbox" :class="{ idle: !items.length }" tabindex="0" data-needs-you
    aria-label="Needs you: requests from your agents" @keydown="onKey">
    <template v-if="items.length">
      <div class="head"><span class="dot"></span>NEEDS YOU <span class="count" data-needs-you-count>{{ items.length }}</span></div>
      <article v-for="(item, index) in items" :key="item.key" class="card" :class="[`card-${item.kind}`, { selected: item.key === selected }]"
        :data-inbox-item="item.key" :data-inbox-selected="item.key === selected" @click="select(index)">
        <div class="meta">
          <span class="kind" :class="`kind-${item.kind}`">{{ kindLabel[item.kind] }}</span>
          <span v-if="item.urgency === 'high' && item.kind === 'decision'" class="urgent">urgent</span>
          <button class="link session" type="button" :data-inbox-open="item.key" @click.stop="emit('select', item.sessionId)">{{ item.sessionTitle }}</button>
          <span v-if="item.sharedBy !== undefined" class="shared">shared by {{ item.sharedBy }}</span>
          <span class="age" :title="item.createdAt">{{ age(item.createdAt, now) }}</span>
        </div>

        <template v-if="item.kind === 'decision'">
          <div class="question" data-inbox-question>{{ item.question }}</div>
          <div v-if="item.context" class="context">{{ item.context }}</div>
          <div v-if="item.deadlineAt" class="deadline">{{ deadlineLabel(item.deadlineAt, now) }}</div>
          <DecisionAnswer v-if="item.canAnswer" :ref="component => keepAnswer(item.key, component)" :question="item.question" :options="item.options"
            :allow-text="item.allowText" :busy="busy === item.key" shortcuts @focusin="select(index)"
            @answer="body => answerDecision(item, body)" @leave="root?.focus({ preventScroll: true })" />
          <div v-else class="view-only">You can see this request; the owner or a collaborator answers it.</div>
        </template>

        <template v-else-if="item.kind === 'approval'">
          <div class="question">{{ permissionTitle(item.tool) }}</div>
          <pre v-if="item.summary" class="summary">{{ item.summary }}</pre>
          <div class="actions answer-controls">
            <button type="button" class="primary" :disabled="busy === item.key" data-inbox-allow @click.stop="decideApproval(item, 'allow')"><kbd>a</kbd>Allow</button>
            <button type="button" :disabled="busy === item.key" data-inbox-always @click.stop="decideApproval(item, 'allowAlways')"><kbd>A</kbd>Always allow</button>
            <button type="button" class="danger" :disabled="busy === item.key" data-inbox-deny @click.stop="decideApproval(item, 'deny')"><kbd>d</kbd>Deny</button>
          </div>
        </template>

        <template v-else>
          <div class="question">
            <template v-if="item.kind === 'question'">The agent asks you to choose<template v-if="item.question">: {{ item.question }}</template></template>
            <template v-else-if="item.kind === 'failure'">The session failed<template v-if="item.reason">: {{ item.reason }}</template></template>
            <template v-else>The agent is waiting for your reply.</template>
          </div>
          <div class="actions answer-controls"><button type="button" class="primary" @click.stop="emit('select', item.sessionId)"><kbd>o</kbd>Open</button></div>
        </template>
        <p v-if="errors[item.key]" class="err" role="alert">{{ errors[item.key] }}</p>
      </article>
      <div class="hint" aria-hidden="true">j/k move · 1–9 choose · t own words · a allow · A always · d deny · o open</div>
    </template>
    <template v-else>
      <div class="head calm"><span class="dot calm"></span>NOTHING NEEDS YOU</div>
      <p class="idle-text">No agent is waiting for you. Enjoy the silence — or hand out the next task.</p>
      <button class="sm" type="button" @click="emit('new')">+ Give an agent a task</button>
    </template>
  </div>
</template>

<style scoped>
.inbox { flex: 1.2; min-width: min(340px, 100%); background: color-mix(in srgb, var(--warn) 6%, var(--panel)); border: 1px solid color-mix(in srgb, var(--warn) 30%, var(--border-2)); border-radius: var(--radius-lg); padding: 16px 18px; display: flex; flex-direction: column; gap: 11px; outline: none; }
.inbox:focus-visible { box-shadow: 0 0 0 2px var(--warn); }
.inbox.idle { background: var(--panel); border-color: var(--border-2); align-items: flex-start; }
.head { display: flex; align-items: center; gap: 8px; font-weight: 700; color: var(--warn); font-size: 13px; }
.head.calm { color: var(--running); }
.count { background: var(--warn); color: var(--bg); border-radius: 999px; padding: 0 7px; font-size: 12px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--warn); }
.dot.calm { background: var(--running); }
.idle-text { color: var(--muted); font-size: 13px; margin: 0; }
.card { background: var(--input); border: 1px solid var(--border-2); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 7px; }
.card.selected { border-color: var(--warn); }
.meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--muted-2); }
.kind { font-weight: 700; text-transform: uppercase; letter-spacing: .04em; font-size: 11px; color: var(--warn); }
.kind.kind-failure { color: var(--danger); }
.urgent { color: var(--bg); background: var(--danger); border-radius: 6px; padding: 0 6px; font-weight: 700; }
.link.session { background: none; border: none; padding: 0; color: var(--text); font-weight: 600; cursor: pointer; text-align: left; overflow-wrap: anywhere; }
.link.session:hover { text-decoration: underline; }
.age { margin-left: auto; }
.question { font-weight: 600; overflow-wrap: anywhere; }
.context { white-space: pre-wrap; font-size: 13px; color: var(--muted); max-height: 9.5em; overflow-y: auto; overflow-wrap: anywhere; }
.deadline { font-size: 12px; color: var(--muted-2); }
.summary { margin: 0; font-family: var(--mono); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 8em; overflow-y: auto; background: var(--panel); border-radius: 8px; padding: 6px 8px; }
kbd { font-family: var(--mono); font-size: 10px; opacity: .65; border: 1px solid currentColor; border-radius: 4px; padding: 0 4px; }
.view-only { font-size: 12px; color: var(--muted-2); }
.err { color: var(--danger); font-size: 12px; margin: 0; }
.hint { font-size: 11px; color: var(--muted-3); }
.sm { font-size: 12px; padding: 6px 13px; border-radius: 9px; }
@media (max-width: 560px) {
  .inbox { padding: 12px; }
  .hint { display: none; }
  .card { padding: 10px 12px; }
  /* One row on a phone, the title taking what is left: the age on a row of its own cost each request
     the height of a control, and the second one its buttons. */
  .meta { flex-wrap: nowrap; }
  .link.session { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .shared { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .age { flex: none; }
}
@media (max-width: 700px) {
  /* HomeView makes every button 44 px high here. The title keeps that as its hit area, but it reaches
     into the padding and the text around it instead of making its row that high. */
  .meta { margin-block: -10px; }
}
</style>
