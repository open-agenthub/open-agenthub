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

const props = defineProps({
  sessions: { type: Array, default: () => [] },
  needsYou: { type: Object, default: () => ({ decisions: [], approvals: [] }) }
})
const emit = defineEmits(['select', 'changed'])

// Items answered here leave the list at once, before the next poll confirms it.
const answered = ref(new Set())
const items = computed(() => blockingItems({ sessions: props.sessions, ...props.needsYou })
  .filter(item => !answered.value.has(item.key)))
const selected = ref(0)
const texts = ref({})
const busy = ref('')
const errors = ref({})
const now = ref(Date.now())
const root = ref(null)
let clock

watch(items, list => { if (selected.value >= list.length) selected.value = Math.max(0, list.length - 1) })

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

const chooseOption = (item, option) => act(item, () => api.answerDecision(item.id, { option }))
function sendText(item) {
  const text = (texts.value[item.key] || '').trim()
  if (!text) return
  return act(item, () => api.answerDecision(item.id, { text }))
}
const decideApproval = (item, decision) => act(item, () => api.decidePermission(item.sessionId, item.id, decision))

function focusText(item) {
  nextTick(() => root.value?.querySelector(`[data-inbox-text="${item.key}"]`)?.focus())
}

function onKey(event) {
  // Typing an answer must not trigger the shortcuts.
  if (event.target?.closest?.('input, textarea')) return
  const item = items.value[selected.value]
  const action = inboxKey(event, item)
  if (!action) return
  event.preventDefault()
  if (action.move) {
    selected.value = Math.min(items.value.length - 1, Math.max(0, selected.value + action.move))
    nextTick(() => root.value?.querySelector('[data-inbox-selected="true"]')?.scrollIntoView?.({ block: 'nearest' }))
  } else if (action.open) emit('select', item.sessionId)
  else if (action.approval) decideApproval(item, action.approval)
  else if (action.option !== undefined) chooseOption(item, action.option)
  else if (action.text) focusText(item)
}

// The list takes the keyboard as soon as it is there, which is what j/k and the number keys are
// for. The first question often arrives after the page does; it must not take the focus from a
// field or button the person has reached by then.
watch(root, list => {
  if (list && (!document.activeElement || document.activeElement === document.body)) list.focus({ preventScroll: true })
}, { flush: 'post' })

onMounted(() => {
  clock = setInterval(() => { now.value = Date.now() }, 30_000)
})
onBeforeUnmount(() => clearInterval(clock))
</script>

<template>
  <div v-if="items.length" ref="root" class="inbox" tabindex="0" data-needs-you
    aria-label="Questions from your agents" @keydown="onKey">
      <article v-for="(item, index) in items" :key="item.key" class="card" :class="[`card-${item.kind}`, { selected: index === selected }]"
        :data-inbox-item="item.key" :data-inbox-selected="index === selected" @click="selected = index">
        <div class="meta">
          <button class="link session" type="button" :data-inbox-open="item.key" :title="`Open ${item.sessionTitle}`" @click.stop="emit('select', item.sessionId)">{{ item.sessionTitle }}</button>
          <span v-if="item.urgency === 'high' && item.kind === 'decision'" class="urgent">urgent</span>
          <span v-if="item.sharedBy !== undefined" class="shared">shared by {{ item.sharedBy }}</span>
          <span class="age" :title="item.createdAt">{{ age(item.createdAt, now) }}{{ item.createdAt && age(item.createdAt, now) !== 'just now' ? ' ago' : '' }}</span>
        </div>

        <template v-if="item.kind === 'decision'">
          <div class="question" data-inbox-question>{{ item.question }}</div>
          <div v-if="item.context" class="context">{{ item.context }}</div>
          <div v-if="item.deadlineAt" class="deadline">{{ deadlineLabel(item.deadlineAt, now) }}</div>
          <div v-if="item.canAnswer" class="actions answer-controls">
            <button v-for="(option, n) in item.options" :key="n" type="button" :class="{ primary: n === 0 }" :disabled="busy === item.key"
              :data-inbox-option="n" @click.stop="chooseOption(item, n)"><kbd v-if="n < 9">{{ n + 1 }}</kbd>{{ option }}</button>
            <form v-if="item.allowText" class="text" @submit.prevent="sendText(item)">
              <input v-model="texts[item.key]" :data-inbox-text="item.key" :disabled="busy === item.key"
                :placeholder="item.options.length ? 'Or type an answer…' : 'Type your answer…'" aria-label="Your answer" />
              <button type="submit" :class="{ primary: !item.options.length }" :disabled="busy === item.key || !(texts[item.key] || '').trim()">Send</button>
            </form>
          </div>
          <div v-else class="view-only">You can see this request; the owner or a collaborator answers it.</div>
        </template>

        <template v-else-if="item.kind === 'approval'">
          <div class="question">{{ permissionTitle(item.tool) }}</div>
          <pre v-if="item.summary" class="summary">{{ item.summary }}</pre>
          <div class="actions answer-controls">
            <button type="button" class="primary" :disabled="busy === item.key" data-inbox-allow @click.stop="decideApproval(item, 'allow')"><kbd>a</kbd>Allow once</button>
            <button type="button" :disabled="busy === item.key" data-inbox-always @click.stop="decideApproval(item, 'allowAlways')"><kbd>A</kbd>Always allow this tool</button>
            <button type="button" class="danger" :disabled="busy === item.key" data-inbox-deny @click.stop="decideApproval(item, 'deny')"><kbd>d</kbd>Don’t allow</button>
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
.inbox { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(360px, 100%), 1fr)); gap: 18px; outline: none; }
.card { --ask-button: var(--text); --on-ask-button: var(--ask); display: flex; flex-direction: column; gap: 12px; min-width: 0; box-sizing: border-box; padding: 24px; border: 0; border-radius: var(--radius-xl); background: var(--ask); color: var(--text); }
/* The list has the keyboard, the selected card is what its keys act on: the ring marks that card,
   and only then do the keys show on its buttons. They must not take part in the layout: pressing
   the mouse ends :focus-visible, and hints that vanished from the row moved the buttons between
   press and release, so the click was lost. */
.inbox:focus-visible .card.selected { outline: 3px solid var(--accent); outline-offset: 2px; }
kbd { position: absolute; top: -9px; left: 10px; min-width: 18px; box-sizing: border-box; padding: 0 4px; border-radius: 5px; background: var(--accent); color: var(--on-accent); font: 700 11px/18px var(--mono); text-align: center; pointer-events: none; visibility: hidden; }
.inbox:focus-visible .card.selected kbd { visibility: visible; }
.hint { grid-column: 1 / -1; margin-top: -8px; font-size: 13px; color: var(--muted); visibility: hidden; }
.inbox:focus-visible .hint { visibility: visible; }
@media (pointer: coarse) { kbd, .hint { display: none; } }
.meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; font-size: 14px; }
.urgent { padding: 0 8px; border-radius: 6px; background: var(--ask-strong); color: var(--on-ask-strong); font-weight: 700; }
.link.session { min-height: 24px; padding: 0; border: 0; background: none; color: var(--text); font-size: 14px; font-weight: 600; text-align: left; overflow-wrap: anywhere; }
.link.session:hover { text-decoration: underline; }
.age { margin-left: auto; }
.question { font-family: var(--display); font-size: 24px; font-weight: 600; line-height: 1.2; letter-spacing: -.01em; overflow-wrap: anywhere; }
.context { white-space: pre-wrap; font-size: 16px; max-height: 9.5em; overflow-y: auto; overflow-wrap: anywhere; }
.deadline, .view-only { font-size: 14px; }
.summary { margin: 0; max-height: 8em; overflow-y: auto; padding: 10px 12px; border-radius: 10px; background: var(--bg); font: 13px/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.actions { margin-top: auto; padding-top: 4px; gap: 8px; }
.actions button { min-height: 46px; padding: 0 18px; border: 2px solid var(--ask-button); border-radius: 12px; background: transparent; color: var(--ask-button); font-size: 16px; font-weight: 600; }
.actions button:hover { background: color-mix(in srgb, var(--ask-button) 10%, transparent); color: var(--ask-button); border-color: var(--ask-button); }
.actions button.primary, .actions button.primary:hover { background: var(--ask-button); color: var(--on-ask-button); font-weight: 600; }
.actions input { min-height: 46px; padding: 0 14px; font-size: 16px; }
.err { margin: 0; color: var(--danger); font-size: 14px; }
/* The session's name opens it, so it is a full target for a finger; the margin keeps the drawn line where it was. */
@media (pointer: coarse) { .link.session { min-height: 44px; min-width: 44px; margin-block: -10px; } }
@media (max-width: 560px) { .card { padding: 18px; } .question { font-size: 21px; } }
</style>
