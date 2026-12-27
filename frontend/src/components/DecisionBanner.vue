<script setup>
// The open decision requests of this session (#613), above its conversation: where the link a
// chat relay posts (/s/<id>?decision=<id>) lands, and where someone already watching the session
// answers without going back to Home. Same answers, same rules as the Home inbox.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../api.js'
import DecisionAnswer from './DecisionAnswer.vue'
import NavIcon from './NavIcon.vue'

const props = defineProps({
  sessionId: { type: String, required: true },
  /** Whether the person is writing to the agent in the place the sheet would take. */
  writing: { type: Function, default: () => false }
})
// On a phone the open questions are a sheet at the bottom; `sheet` says whether it stands there.
// `done`: the focus was in here and has nowhere to go; true when the person was typing.
const emit = defineEmits(['sheet', 'done'])
const decisions = ref([])
const busy = ref('')
const errors = ref({})
const focused = new URLSearchParams(location.search).get('decision')
let timer
let answering = ''

const open = computed(() => decisions.value.filter(d => d.status === 'pending'))

async function refresh() {
  try { decisions.value = (await api.listSessionDecisions(props.sessionId)) || [] } catch { /* older backend */ }
}

async function answer(d, body) {
  answering = holdsFocus() ? (body.text ? 'text' : 'option') : ''
  busy.value = d.id
  errors.value = { ...errors.value, [d.id]: '' }
  try { await api.answerDecision(d.id, body) } catch (e) {
    errors.value = { ...errors.value, [d.id]: e.status === 409 ? 'Already answered elsewhere.' : String(e.message || e) }
  } finally {
    busy.value = ''
    await refresh()
    await nextTick()
    answering = ''
  }
}

onMounted(() => {
  refresh()
  // The agent is blocked in its tool call while this is open; the same cadence as the approvals.
  timer = setInterval(refresh, 5000)
})
onBeforeUnmount(() => clearInterval(timer))
// Set aside to write to the agent first. A question that was not there yet opens the sheet again,
// except over someone who is writing: the sheet stands where their field is, and the next letters
// would be lost with it. They hear of it and open it themselves.
const later = ref(false)
const root = ref(null)
const news = ref('')
const answerable = computed(() => open.value.some(d => d.canAnswer))
// A viewer sees the question but cannot answer it, and is not told to.
const ASKS_YOU = 'The agent asks you to decide', ASKS_OTHERS = 'Waiting for the owner or a collaborator'
const whom = d => d.canAnswer ? ASKS_YOU : ASKS_OTHERS
const asks = computed(() => !answerable.value ? ASKS_OTHERS : open.value.length === 1 ? ASKS_YOU : `${open.value.length} questions for you`)
watch(open, (now, before = []) => {
  const added = now.filter(d => !before.some(b => b.id === d.id))
  if (!added.length) { if (!now.length) news.value = ''; return }
  news.value = `${whom(added[0])}: ${added[0].question}`
  later.value = props.writing()
})
watch(() => answerable.value && !later.value, value => emit('sheet', value), { immediate: true })

const focusHeading = () => root.value?.querySelector('[data-decision-heading]')?.focus({ preventScroll: true })
const holdsFocus = () => Boolean(root.value?.contains(document.activeElement))
// A question can also go because it was answered elsewhere. The focus goes to the next one, or back
// to where the person writes to the agent; with its element gone it would be on the page.
watch(open, async (now, before) => {
  if (before.every(b => now.some(d => d.id === b.id)) || !(holdsFocus() || answering)) return
  const typed = Boolean(document.activeElement?.matches?.('textarea') || answering === 'text')
  await nextTick()
  if (holdsFocus() && document.activeElement !== document.body) return
  if (now.length) focusHeading()
  else emit('done', typed)
})
async function setAside(value = true) {
  if (later.value === value) return
  later.value = value
  await nextTick()
  if (value) emit('done', true)
  else focusHeading()
}
defineExpose({ setAside })
</script>

<template>
  <div ref="root" class="decisions" :class="{ later, none: !open.length }" data-decision-sheet>
    <!-- Always in the page, so that a question arriving in it is read out. -->
    <p class="news" role="status" data-decision-news>{{ news }}</p>
    <template v-if="open.length">
      <div class="sheet-head">
        <span class="asks">{{ asks }}</span>
        <button v-if="answerable && !later" type="button" class="set-aside" data-decision-later @click="setAside()">Later</button>
      </div>
      <button v-if="answerable && later" type="button" class="review" data-decision-review @click="setAside(false)">
        <b>{{ open.length === 1 ? 'Review question' : `Review ${open.length} questions` }}</b><span class="first">{{ open[0].question }}</span><NavIcon name="up" /></button>
      <section v-for="d in open" :key="d.id" class="decision" :class="{ focused: d.id === focused }" :aria-labelledby="`decision-${d.id}`" :data-decision-banner="d.id">
        <div :id="`decision-${d.id}`" class="head" role="heading" aria-level="2" tabindex="-1" data-decision-heading><b>{{ whom(d) }}:</b> {{ d.question }}<span v-if="d.urgency === 'high'" class="urgent">urgent</span></div>
        <div v-if="d.context" class="context">{{ d.context }}</div>
        <DecisionAnswer v-if="d.canAnswer" :question="d.question" :options="d.options" :allow-text="d.allowText" :busy="busy === d.id"
          @answer="body => answer(d, body)" />
        <div v-else class="dim">The owner or a collaborator answers this.</div>
        <p v-if="errors[d.id]" class="err" role="alert">{{ errors[d.id] }}</p>
      </section>
    </template>
  </div>
</template>

<style scoped>
.decision { margin: 8px 12px; padding: 10px 12px; border: 1px solid var(--warn); border-radius: 10px; background: var(--panel); font-size: 13px; display: flex; flex-direction: column; gap: 8px; }
.decision.focused { box-shadow: 0 0 0 2px var(--warn); }
.head { overflow-wrap: anywhere; }
.urgent { margin-left: 8px; color: var(--bg); background: var(--danger); border-radius: 6px; padding: 0 6px; font-weight: 700; font-size: 11px; }
.context { white-space: pre-wrap; color: var(--muted); max-height: 8em; overflow-y: auto; overflow-wrap: anywhere; }
.dim { color: var(--muted-2); font-size: 12px; }
.err { color: var(--danger); font-size: 12px; margin: 0; }
.sheet-head, .review { display: none; }
.news { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%); }
.head:focus { outline: none; } .head:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 4px; }
/* A phone: at the bottom, where the thumb is, over the place of the composer (#783). */
@media (max-width: 760px) {
  .decisions.none { display: contents; }
  .decisions:not(.none) { position: relative; flex: none; max-height: 60%; overflow-y: auto; border-radius: 20px 20px 0 0; background: var(--ask); color: var(--strong); }
  /* Stays while several questions scroll. */
  .sheet-head { position: sticky; z-index: 1; top: 0; display: flex; align-items: center; justify-content: space-between; min-height: 48px; padding: 4px 8px 0 16px; background: var(--ask); font-size: 14px; }
  .decision { margin: 0; padding: 8px 16px 16px; border: 0; border-radius: 0; background: none; font-size: 15px; gap: 12px; }
  .decision + .decision { padding-top: 16px; border-top: 1px solid var(--warn-line); }
  .decision.focused { box-shadow: none; }
  .head { font-size: 18px; line-height: 1.35; } .head b { display: none; }
  .context, .dim { color: inherit; font-size: 15px; }
  .err { font-size: 14px; }
  .decision :deep(.answer-controls) { display: flex; flex-wrap: wrap; gap: 8px; }
  .decision :deep(.answer-controls > button) { flex: 1 1 40%; min-height: 48px; font-size: 16px; }
  /* As in the Inbox: the accent blue belongs to the person's own actions, not to a question. */
  .decision :deep(.answer-controls > button.primary) { flex-basis: 100%; border-color: var(--strong); background: var(--strong); color: var(--bg); }
  .decision :deep(.answer-controls form) { flex: 1 1 100%; }
  .decision :deep(textarea) { font-size: 16px; }
  .set-aside { min-height: 44px; border: 0; background: none; color: inherit; font-size: 15px; text-decoration: underline; }
  .review { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 48px; padding: 0 16px; border: 0; background: none; color: inherit; font-size: 15px; text-align: left; }
  .review b { flex: none; } .review .first { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 400; }
  .later .sheet-head { display: none; }
  .later .decision { display: none; }
}
</style>
