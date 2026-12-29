<script setup>
// What the agent of this session asked for with `secret_request` (docs/session-secrets.md), answered
// where it asked (#827). The value goes from the field straight to the call Settings → Secrets uses,
// which stores and grants in one step. It is not a message: nothing here touches the conversation, the
// composer's draft or browser storage, and the field is emptied as soon as the hub has the value.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { api } from '../api.js'
import { MAX_SECRET_BYTES, secretPlace, secretValueBytes } from '../lib/secrets.js'
import SecretRestartNote from './SecretRestartNote.vue'
import SecretValueField from './SecretValueField.vue'

const props = defineProps({ session: { type: Object, required: true } })
// `open`: how many requests wait, for the mark on Chat when a pane covers this card.
// `done`: the focus was in here and has nowhere to go.
const emit = defineEmits(['open', 'done', 'restarted'])
const uid = useId()
const root = ref(null)
const requests = ref([])
const stored = ref([])
const values = ref({})
const errors = ref({})
const busy = ref('')
const news = ref('')
// What the last answer gave, or why a request went away while someone was typing.
const outcome = ref(null)
let timer

async function refresh() {
  const id = props.session.id
  try {
    const listed = (await api.listSecretRequests(id)) || []
    // The person switched sessions while this was on its way.
    if (id === props.session.id) requests.value = listed
  } catch { /* older backend, or a failed poll: keep what is shown, a value may be half typed */ }
}

// A secret already stored under this name can be given without typing it again. With two of them
// there is no telling which one the agent means; Settings → Secrets shows both.
const storedFor = request => {
  const known = stored.value.filter(s => s.name === request.name && s.delivery === request.delivery)
  return known.length === 1 ? known[0] : null
}
const canSave = request => !busy.value && Boolean(values.value[request.id]) && secretValueBytes(values.value[request.id]) <= MAX_SECRET_BYTES
const holdsFocus = () => Boolean(root.value?.contains(document.activeElement))
const link = request => `/settings/secrets?request=${encodeURIComponent(request.id)}`

watch(requests, async (now, before) => {
  emit('open', now.length)
  const added = now.filter(r => !before.some(b => b.id === r.id))
  if (added.length) {
    news.value = `The agent asks for the secret ${added[0].name}`
    try { stored.value = (await api.listSecrets()) || [] } catch { stored.value = [] }
  } else if (!now.length) news.value = ''
  for (const gone of before.filter(b => !now.some(r => r.id === b.id))) {
    if (values.value[gone.id] && busy.value !== gone.id) outcome.value = { closed: true, name: gone.name }
    forget(gone.id)
  }
})
function forget(id) {
  delete values.value[id]
  delete errors.value[id]
}

async function finish(id, focused) {
  requests.value = requests.value.filter(r => r.id !== id)
  await nextTick()
  if (!focused) return
  const next = root.value?.querySelector('[data-secret-outcome], [data-secret-request-heading]')
  if (next) next.focus({ preventScroll: true })
  else emit('done')
}

async function provide(request, existing) {
  if (busy.value || (!existing && !canSave(request))) return
  const sessionId = props.session.id, focused = holdsFocus(), known = existing || storedFor(request)
  busy.value = request.id
  errors.value[request.id] = ''
  outcome.value = null
  try {
    const grant = await api.provideSecretRequest(request.id, {
      id: known?.id, name: request.name, delivery: request.delivery,
      // Null keeps the stored value.
      value: existing ? null : values.value[request.id],
      description: known?.description || request.purpose || null
    })
    forget(request.id)
    if (sessionId !== props.session.id) return
    outcome.value = grant
    await finish(request.id, focused)
  } catch (e) {
    if (e.status === 409) {
      forget(request.id)
      if (sessionId !== props.session.id) return
      outcome.value = { closed: true, unsure: true, name: request.name }
      await finish(request.id, focused)
    } else errors.value[request.id] = e.status ? String(e.message || e) : 'Could not reach the hub. Your entry is still here; try again.'
  } finally { busy.value = '' }
}

async function refuse(request) {
  if (busy.value) return
  const focused = holdsFocus()
  busy.value = request.id
  try {
    await api.refuseSecretRequest(request.id)
    forget(request.id)
    await finish(request.id, focused)
  } catch (e) { errors.value[request.id] = String(e.message || e) }
  finally { busy.value = '' }
}
function dismiss() { outcome.value = null; emit('done') }
// The hub reports a pending restart only with the next poll of the session list.
const restartSession = computed(() => ({ ...props.session, secretsPendingRestart: true, secretsWithdrawn: false, scheduleSecretsOutdated: false }))

onMounted(() => {
  refresh()
  // The same cadence as the approvals next to it: the agent waits in its call while this is open.
  timer = setInterval(refresh, 5000)
})
onBeforeUnmount(() => clearInterval(timer))
watch(() => props.session.id, () => {
  values.value = {}; errors.value = {}; outcome.value = null; requests.value = []
  refresh()
})
</script>

<template>
  <div ref="root" class="secret-requests" :class="{ none: !requests.length && !outcome }" data-secret-card>
    <!-- Always in the page, so that a request arriving in it is read out. -->
    <p class="news" role="status" data-secret-news>{{ news }}</p>
    <form v-for="request in requests" :key="request.id" class="request" :aria-labelledby="`${uid}-${request.id}`" :data-secret-request="request.id" @submit.prevent="provide(request)">
      <div :id="`${uid}-${request.id}`" class="head" role="heading" aria-level="2" tabindex="-1" data-secret-request-heading>The agent asks for the secret <code>{{ request.name }}</code></div>
      <p v-if="request.purpose" class="purpose">{{ request.purpose }}</p>
      <div v-if="storedFor(request)" class="stored">
        <span>You already have a secret with this name.</span>
        <button type="button" :disabled="!!busy" data-secret-request-stored @click="provide(request, storedFor(request))">Use the stored one</button>
      </div>
      <label :for="`${uid}-${request.id}-value`">{{ storedFor(request) ? 'Or a new value, which replaces the stored one wherever it is used' : 'Value' }}</label>
      <SecretValueField :id="`${uid}-${request.id}-value`" v-model="values[request.id]" :delivery="request.delivery" :disabled="busy === request.id"
        :aria-describedby="request.delivery === 'file' ? undefined : `${uid}-${request.id}-hint`" data-secret-request-value />
      <p :id="`${uid}-${request.id}-hint`" class="hint">Goes to your secrets and to this session as <code>{{ secretPlace(request) }}</code>, not into the conversation. The agent can read it.</p>
      <p v-if="errors[request.id]" class="err" role="alert" data-secret-request-error>{{ errors[request.id] }}</p>
      <div class="actions">
        <button type="submit" class="primary" :disabled="!canSave(request)" data-secret-request-save>{{ busy === request.id ? 'Saving…' : 'Give it to the agent' }}</button>
        <button type="button" :disabled="!!busy" data-secret-request-refuse @click="refuse(request)">Refuse</button>
        <a :href="link(request)" data-secret-request-add>Open in Settings</a>
      </div>
    </form>
    <div v-if="outcome" class="request outcome" role="status" tabindex="-1" data-secret-outcome>
      <div class="told">
        <span v-if="outcome.unsure">The request for <code>{{ outcome.name }}</code> was closed in the meantime. <a href="/settings/secrets">Settings → Secrets</a> shows whether it was stored.</span>
        <span v-else-if="outcome.closed">The request for <code>{{ outcome.name }}</code> is closed. What you typed was not saved.</span>
        <span v-else-if="outcome.delivery === 'file'"><b>{{ outcome.name }}</b> is stored. The agent finds it as <code>{{ secretPlace(outcome) }}</code> within about a minute.</span>
        <span v-else-if="outcome.restartRequired"><b>{{ outcome.name }}</b> is stored. The agent gets <code>{{ secretPlace(outcome) }}</code> at its next start.</span>
        <span v-else><b>{{ outcome.name }}</b> is stored. The agent has it as <code>{{ secretPlace(outcome) }}</code>.</span>
        <button type="button" class="close" aria-label="Close" data-secret-outcome-close @click="dismiss">×</button>
      </div>
      <SecretRestartNote v-if="outcome.restartRequired" brief :session="restartSession" @restarted="outcome = null; emit('restarted', $event)" />
    </div>
  </div>
</template>

<style scoped>
.secret-requests { flex: none; box-sizing: border-box; width: 100%; max-width: 904px; max-height: 60%; margin: 0 auto; padding: 6px 32px 0; overflow-y: auto; }
.secret-requests.none { display: contents; }
.news { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%); }
.request { display: flex; flex-direction: column; gap: 8px; margin: 0 0 6px; padding: 14px 16px; border-radius: 16px; background: var(--ask); color: var(--strong); font-size: 14px; }
.head { font-size: 16px; font-weight: 600; overflow-wrap: anywhere; }
.head:focus, .outcome:focus { outline: none; }
.head:focus-visible, .outcome:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
code { font-family: var(--mono); font-size: .92em; overflow-wrap: anywhere; }
p { margin: 0; }
/* The agent writes it, at any length. */
.purpose { max-height: 6em; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.stored { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
label { margin: 0; color: inherit; font-size: 14px; font-weight: 600; }
.request :deep(:is(input, textarea)) { background: var(--input); color: var(--text); }
.request :deep(textarea) { height: 110px; min-height: 66px; }
.request :deep(.meta:not(.over)) { color: inherit; }
.hint { font-size: 13px; }
.err { color: var(--danger); overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.request button { min-height: 36px; border-color: var(--strong); background: none; color: inherit; }
.request button.primary { background: var(--strong); color: var(--bg); }
.request button:disabled { opacity: .5; }
.actions a { margin-left: auto; padding: 8px 4px; }
.request a { color: inherit; text-decoration: underline; }
.told { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.request .close { flex: none; width: 36px; padding: 0; border: 0; font-size: 20px; line-height: 1; }
.outcome :deep(.secret-restart) { margin: 0; padding: 0; border: 0; font-size: 13px; }
.outcome :deep(button) { padding-inline: 14px; border-color: var(--strong); background: none; color: inherit; font-size: 14px; }
@media (max-width: 640px) {
  .secret-requests { padding-inline: 10px; }
  /* The message field makes room (TerminalView), so that the button below the value is on screen. */
  :global(:root[data-keyboard-open] .secret-requests:focus-within) { max-height: 100%; }
}
@media (pointer: coarse), (max-width: 760px) {
  .request button, .request :deep(button), .actions a { min-height: 44px; }
  .actions button { padding-inline: 11px; }
  .actions { gap: 6px; }
  .request .close { width: 44px; }
  .actions a { display: inline-flex; align-items: center; box-sizing: border-box; }
  /* Below 16 px iOS zooms the page into the field and leaves it there. */
  .request :deep(:is(input, textarea)) { min-height: 44px; font-size: 16px; }
}
</style>
