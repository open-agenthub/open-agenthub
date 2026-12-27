<script setup>
// The open decision requests of this session (#613), above its conversation: where the link a
// chat relay posts (/s/<id>?decision=<id>) lands, and where someone already watching the session
// answers without going back to Home. Same answers, same rules as the Home inbox.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../api.js'
import DecisionAnswer from './DecisionAnswer.vue'

const props = defineProps({ sessionId: { type: String, required: true } })
// On a phone the open questions are a sheet at the bottom; `sheet` says whether it stands there.
const emit = defineEmits(['sheet'])
const decisions = ref([])
const busy = ref('')
const errors = ref({})
const focused = new URLSearchParams(location.search).get('decision')
let timer

const open = computed(() => decisions.value.filter(d => d.status === 'pending'))

async function refresh() {
  try { decisions.value = (await api.listSessionDecisions(props.sessionId)) || [] } catch { /* older backend */ }
}

async function answer(d, body) {
  busy.value = d.id
  errors.value = { ...errors.value, [d.id]: '' }
  try { await api.answerDecision(d.id, body) } catch (e) {
    errors.value = { ...errors.value, [d.id]: e.status === 409 ? 'Already answered elsewhere.' : String(e.message || e) }
  } finally {
    busy.value = ''
    await refresh()
  }
}

onMounted(() => {
  refresh()
  // The agent is blocked in its tool call while this is open; the same cadence as the approvals.
  timer = setInterval(refresh, 5000)
})
onBeforeUnmount(() => clearInterval(timer))
// Set aside to write to the agent first. A question that was not there yet opens the sheet again.
const later = ref(false)
watch(() => open.value.map(d => d.id), (ids, before = []) => { if (ids.some(id => !before.includes(id))) later.value = false })
watch(() => open.value.some(d => d.canAnswer) && !later.value, value => emit('sheet', value), { immediate: true })
watch(() => props.sessionId, refresh)
</script>

<template>
  <div v-if="open.length" class="decisions" :class="{ later }" data-decision-sheet>
  <button v-if="open.some(d => d.canAnswer)" type="button" class="set-aside" :aria-expanded="later ? 'false' : 'true'" data-decision-later @click="later = !later">{{ later ? (open.length === 1 ? 'The agent asks you to decide' : `${open.length} questions wait for you`) : 'Later' }}</button>
  <section v-for="d in open" :key="d.id" class="decision" :class="{ focused: d.id === focused }" :data-decision-banner="d.id">
    <div class="head"><b>The agent asks you to decide:</b> {{ d.question }}<span v-if="d.urgency === 'high'" class="urgent">urgent</span></div>
    <div v-if="d.context" class="context">{{ d.context }}</div>
    <DecisionAnswer v-if="d.canAnswer" :question="d.question" :options="d.options" :allow-text="d.allowText" :busy="busy === d.id"
      @answer="body => answer(d, body)" />
    <div v-else class="dim">The owner or a collaborator answers this.</div>
    <p v-if="errors[d.id]" class="err" role="alert">{{ errors[d.id] }}</p>
  </section>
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
.set-aside { display: none; }
/* A phone: at the bottom, where the thumb is, over the place of the composer (#783). */
@media (max-width: 760px) {
  .decisions { order: 1; position: relative; flex: none; max-height: 60%; overflow-y: auto; border-radius: 20px 20px 0 0; background: var(--ask); color: var(--strong); }
  .decision { margin: 0; padding: 16px; border: 0; border-radius: 0; background: none; font-size: 15px; gap: 12px; }
  .decision + .decision { border-top: 1px solid var(--warn-line); }
  .decision.focused { box-shadow: none; }
  .decision:first-of-type .head { padding-right: 84px; }
  .head { font-size: 18px; line-height: 1.35; } .head b { display: block; font-size: 14px; font-weight: 500; }
  .context, .dim { color: inherit; font-size: 15px; }
  .err { font-size: 14px; }
  .decision :deep(.answer-controls) { display: flex; flex-wrap: wrap; gap: 8px; }
  .decision :deep(.answer-controls > button) { flex: 1 1 40%; min-height: 48px; font-size: 16px; }
  /* As in the Inbox: the accent blue belongs to the person's own actions, not to a question. */
  .decision :deep(.answer-controls > button.primary) { flex-basis: 100%; border-color: var(--strong); background: var(--strong); color: var(--bg); }
  .decision :deep(.answer-controls form) { flex: 1 1 100%; }
  .decision :deep(textarea) { font-size: 16px; }
  .set-aside { position: absolute; z-index: 1; top: 8px; right: 8px; display: block; min-height: 44px; border: 0; background: none; color: inherit; font-size: 15px; text-decoration: underline; }
  .later .set-aside { position: static; width: 100%; min-height: 48px; text-align: left; text-decoration: none; }
  .later .decision { display: none; }
}
</style>
