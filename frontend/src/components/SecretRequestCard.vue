<script setup>
// What the agent of this session asked for with `secret_request` (docs/session-secrets.md), answered
// where it asked (#827). The value goes from the field straight to the call Settings → Secrets uses,
// which stores and grants in one step. It is not a message: nothing here touches the conversation, the
// composer's draft or browser storage, and the field is emptied as soon as the hub has the value.
// People the session is shared with see it too: a collaborator can enter a new value, which goes to
// the owner's secrets, a viewer only reads that one is waiting. The hub decides (`canAnswer`).
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { api } from '../api.js'
import { auth } from '../auth.js'
import BrowserGrantNotice from './BrowserGrantNotice.vue'
import { MAX_SECRET_BYTES, deliveryError, entryFate, requestConflict, secretPlace, secretValueBytes, siteWarning } from '../lib/secrets.js'
import { sessionCapabilities } from '../lib/access.js'
import SecretRestartNote from './SecretRestartNote.vue'
import SecretValueField from './SecretValueField.vue'

const props = defineProps({ session: { type: Object, required: true } })
// `open`: how many requests wait, for the mark on Chat when a pane covers this card.
// `done`: the focus was in here and has nowhere to go.
// `past`: how many are answered or expired, for the entry in the session's menu.
const emit = defineEmits(['open', 'done', 'restarted', 'past'])
const uid = useId()
const root = ref(null)
const owns = computed(() => sessionCapabilities(props.session).canManage)
// An older hub lists requests to the owner alone and does not send this.
const canAnswer = request => request.canAnswer ?? owns.value
const requests = ref([])
// Answered or expired, newest first.
const past = ref([])
const stored = ref([])
const values = ref({})
// request id -> id of the stored secret its new value replaces. Never set by the page itself.
const replaces = ref({})
const errors = ref({})
// request id -> also type a new browser secret into normal text fields. Only an owner is offered this.
const anyFields = ref({})
// Requests whose answer was sent without the page learning what became of it.
const sent = new Set()
const busy = ref('')
const news = ref('')
// What the last answer gave, or why a request went away while someone was typing.
const outcome = ref(null)
// Said in the outcome already, so not once more as a notice. The record has them all the same.
const told = ref(new Set())
// Answered from here, so that their leaving the list is not taken for someone else's doing.
const answered = new Set()
let timer

// One read for both: an answer given between two reads, or while the page was closed, is in the
// record even if its request was never seen here.
async function refresh() {
  const id = props.session.id
  let rows
  try { rows = (await api.secretRequestHistory(id)) || [] } catch (e) {
    // An older hub keeps no record. A failed poll keeps what is shown: a value may be half typed.
    if (e.status !== 404 && e.status !== 405) return
    try { rows = (await api.listSecretRequests(id)) || [] } catch { return }
  }
  // The person switched sessions while this was on its way.
  if (id !== props.session.id) return
  past.value = rows.filter(r => r.status !== 'pending')
  requests.value = rows.filter(r => r.status === 'pending')
}

// Answers by others that this person has not closed yet. Only a time is kept in the browser.
const SEEN = `agenthub.secretAnswers.${auth.user}`
const readSeen = () => { try { return JSON.parse(localStorage.getItem(SEEN)) || {} } catch { return {} } }
const seenUntil = ref(0)
const loadSeen = () => { seenUntil.value = readSeen()[props.session.id] || Date.now() - 24 * 60 * 60 * 1000 }
const at = row => Date.parse(row.resolvedAt) || 0
const isMine = row => row.answeredBy === auth.user
const notices = computed(() => past.value.filter(r => r.answeredBy && !isMine(r) && at(r) > seenUntil.value && !told.value.has(r.id)).slice(0, 3))
const earlier = computed(() => past.value.filter(r => !notices.value.includes(r) && r.id !== outcome.value?.id).slice(0, 20))
watch(() => past.value.length, count => emit('past', count))
// Opened from the session's menu, the only way to the record once nothing else is shown here.
const recordShown = ref(false)
const record = ref(null)
async function showRecord() {
  recordShown.value = true
  await nextTick()
  if (record.value) record.value.open = true
  const target = record.value?.querySelector('summary') || root.value?.querySelector('[data-secret-notices], [data-secret-outcome]')
  target?.focus()
}
function closeRecord() {
  // It stays below a card or a notice, folded as before.
  if (record.value) record.value.open = false
  recordShown.value = false
  emit('done')
}
defineExpose({ showRecord })
const what = row => row.status === 'provided' ? 'entered' : 'refused'
function when(row) {
  const date = new Date(at(row)), today = date.toDateString() === new Date().toDateString()
  return at(row) ? date.toLocaleString([], today ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''
}
function closeNotices() {
  seenUntil.value = Math.max(seenUntil.value, ...notices.value.map(at))
  try {
    const all = Object.entries({ ...readSeen(), [props.session.id]: seenUntil.value }).sort((a, b) => b[1] - a[1]).slice(0, 50)
    localStorage.setItem(SEEN, JSON.stringify(Object.fromEntries(all)))
  } catch { /* Storage can be disabled; then it is closed for this visit. */ }
  emit('done')
}

// Secrets already stored under this name can be given without typing them again. Each is shown with
// where it comes from: the name alone can belong to something else, or to a collaborator's entry.
const storedFor = request => stored.value.filter(s => s.name === request.name && s.delivery === request.delivery)
const describe = secret => `${secret.description || 'No description'}${secret.updatedAt ? ` · changed ${new Date(secret.updatedAt).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' })}` : ''}`
// A stored secret the owner has not allowed on the website the agent asks for: giving it adds the website, and the
// button says so.
const siteMissing = (request, secret) => Boolean(request.site) && !secret.sites?.includes(request.site)
const warningFor = request => request.site ? siteWarning(request.site, storedFor(request).flatMap(s => s.sites || [])) : ''
const sitesFor = (request, known) => !request.site || known && !siteMissing(request, known) ? {}
  : known ? { sites: [...(known.sites || []), request.site] } : { sites: [request.site], anyField: Boolean(anyFields.value[request.id]) }
// What the button does, in the action area itself: the choices above it scroll out of sight (#958).
const replaced = request => storedFor(request).find(s => s.id === replaces.value[request.id])
const canSave = request => !busy.value && Boolean(values.value[request.id]) && secretValueBytes(values.value[request.id]) <= MAX_SECRET_BYTES
const holdsFocus = () => Boolean(root.value?.contains(document.activeElement))
const link = request => `/settings/secrets?request=${encodeURIComponent(request.id)}`

// Runs before the page is changed, so the focus is still where the person left it.
watch(requests, async (now, before) => {
  emit('open', now.filter(canAnswer).length)
  const gone = before.filter(b => !now.some(r => r.id === b.id) && !answered.has(b.id) && busy.value !== b.id)
  const focused = gone.some(g => root.value?.querySelector(`[data-secret-request="${g.id}"]`)?.contains(document.activeElement))
  for (const request of gone) closedElsewhere(request)
  const added = now.filter(r => !before.some(b => b.id === r.id))
  if (added.length) news.value = canAnswer(added[0]) ? `The agent asks for the secret ${added[0].name}` : `The agent waits for the secret ${added[0].name}`
  else if (gone.length) {
    const row = past.value.find(r => r.id === gone[0].id)
    news.value = row?.answeredBy ? `${isMine(row) ? 'You' : row.answeredBy} ${what(row)} the secret ${row.name}` : `The agent no longer waits for the secret ${gone[0].name}`
  } else if (!now.length) news.value = ''
  // Someone else's store is not this one's: a collaborator's own secrets have no place here.
  if (added.length && owns.value) void loadStored()
  if (!focused) return
  await nextTick()
  // Moved only if it was lost with the field: the person may be somewhere else by now.
  if (!document.activeElement || document.activeElement === document.body) focusNext()
})
async function loadStored() {
  const id = props.session.id
  let list = []
  try { list = (await api.listSecrets()) || [] } catch { /* a new value can still be entered */ }
  if (id === props.session.id) stored.value = list
}
function focusNext() {
  const next = root.value?.querySelector('[data-secret-outcome], [data-secret-notices], [data-secret-request-heading]')
  if (next) next.focus({ preventScroll: true })
  else emit('done')
}
// Someone else answered, or the agent stopped waiting: a typed value went nowhere.
function closedElsewhere(request) {
  const typed = Boolean(values.value[request.id]), row = past.value.find(r => r.id === request.id), unsure = sent.has(request.id)
  forget(request.id)
  if (request.sessionId && request.sessionId !== props.session.id || !typed) return
  tell(request, row, { sent: unsure, cleanup: row?.cleanupPending ? 'pending' : '' })
}
function tell(request, row, more = {}) {
  told.value = new Set([...told.value, request.id])
  outcome.value = { closed: true, id: request.id, name: request.name, by: row?.answeredBy, mine: Boolean(row && isMine(row)), refused: row?.status === 'refused', ...more }
}
// The record says when a late entry is finally out of the session.
const fate = computed(() => {
  const told = outcome.value, row = past.value.find(r => r.id === told?.id)
  return entryFate(told?.cleanup === 'pending' && row && !row.cleanupPending ? { ...told, cleanup: 'done' } : told || {})
})
function forget(id) {
  sent.delete(id)
  delete values.value[id]
  delete replaces.value[id]
  delete errors.value[id]
  delete anyFields.value[id]
}

async function finish(id, focused) {
  answered.add(id)
  requests.value = requests.value.filter(r => r.id !== id)
  await nextTick()
  // While the hub was working the person may have gone on elsewhere.
  if (focused && (!document.activeElement || document.activeElement === document.body)) focusNext()
}

async function provide(request, existing) {
  if (busy.value || (!existing && !canSave(request))) return
  // Only what the person chose from the list they see. Looking the name up here would replace a
  // secret that came up while they were typing.
  const known = existing || storedFor(request).find(s => s.id === replaces.value[request.id])
  const sessionId = props.session.id, focused = holdsFocus()
  busy.value = request.id
  errors.value[request.id] = ''
  outcome.value = null
  try {
    const grant = await api.provideSecretRequest(request.id, {
      id: known?.id, name: request.name, delivery: request.delivery,
      // Null keeps the stored value.
      value: existing ? null : values.value[request.id],
      // For a collaborator the hub writes who entered it instead.
      description: known ? known.description || null : request.purpose || null,
      ...sitesFor(request, known)
    })
    forget(request.id)
    if (sessionId !== props.session.id) return
    outcome.value = { ...grant, id: request.id, site: request.site }
    news.value = `The secret ${grant.name} is stored`
    await finish(request.id, focused)
  } catch (e) {
    const conflict = requestConflict(e)
    if (conflict && e.body?.error === 'request_closed') {
      forget(request.id)
      if (sessionId !== props.session.id) return
      tell(request, e.body, { replaced: Boolean(e.body.replaced), cleanup: e.body.cleanup })
      news.value = conflict
      await finish(request.id, focused)
      return
    }
    const failed = deliveryError(e)
    if (!e.status || e.body?.replaced || e.body?.cleanup === 'pending') sent.add(request.id)
    // What the hub may have stored under this name by now.
    if (e.body?.replaced && owns.value) void loadStored()
    errors.value[request.id] = failed ? `${failed} Your entry is still here.`
      : !e.status ? 'Could not reach the hub. Your entry is still here; try again.'
      : e.status >= 500 ? 'The hub could not deliver it. Your entry is still here; try again.' : String(e.message || e)
  } finally { busy.value = '' }
}

async function refuse(request) {
  if (busy.value) return
  const focused = holdsFocus()
  busy.value = request.id
  try {
    await api.refuseSecretRequest(request.id)
    forget(request.id)
    news.value = `You refused the secret ${request.name}`
    await finish(request.id, focused)
  } catch (e) { errors.value[request.id] = requestConflict(e) || String(e.message || e) }
  finally { busy.value = '' }
}
function dismiss() { outcome.value = null; emit('done') }
// The hub reports a pending restart only with the next poll of the session list.
const restartSession = computed(() => ({ ...props.session, secretsPendingRestart: true, secretsWithdrawn: false, scheduleSecretsOutdated: false }))

// With large text the action area can be taller than the card. Sticky, its top could then not be reached at all, and
// that is where it says what the button allows. So the card takes more room, and if that is not enough the area scrolls.
const room = ref('')
const measure = () => {
  const all = root.value?.parentElement?.clientHeight || 0
  const foot = Math.max(0, ...[...root.value?.querySelectorAll('.foot') || []].map(e => e.offsetHeight))
  room.value = !all || foot + 8 <= all * .6 ? '' : foot + 8 <= all ? 'tall' : 'flow'
}
const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
watch(requests, async () => {
  await nextTick()
  sizes?.disconnect()
  if (root.value?.parentElement) sizes?.observe(root.value.parentElement)
  for (const foot of root.value?.querySelectorAll('.foot') || []) sizes?.observe(foot)
})
onBeforeUnmount(() => sizes?.disconnect())
onMounted(() => {
  loadSeen()
  refresh()
  // The same cadence as the approvals next to it: the agent waits in its call while this is open.
  timer = setInterval(refresh, 5000)
})
onBeforeUnmount(() => clearInterval(timer))
watch(() => props.session.id, () => {
  sent.clear(); recordShown.value = false
  values.value = {}; replaces.value = {}; errors.value = {}; anyFields.value = {}; outcome.value = null; requests.value = []; past.value = []; stored.value = []
  loadSeen()
  refresh()
})
</script>

<template>
  <div ref="root" class="secret-requests" :class="{ tall: room, flow: room === 'flow', none: !requests.length && !outcome && !notices.length && !recordShown }" data-secret-card>
    <!-- Always in the page, so that a request or a result arriving in it is read out. -->
    <p class="news" role="status" data-secret-news>{{ news }}</p>
    <form v-for="(request, index) in requests" :key="request.id" class="request" :aria-labelledby="`${uid}-${request.id}`" :data-secret-request="request.id" @submit.prevent="provide(request)">
      <div :id="`${uid}-${request.id}`" class="head" role="heading" aria-level="2" tabindex="-1" data-secret-request-heading>{{ canAnswer(request) ? 'The agent asks for the secret' : 'The agent waits for the secret' }} <code>{{ request.name }}</code><span v-if="requests.length > 1" class="count"> · {{ index + 1 }} of {{ requests.length }}</span></div>
      <p v-if="request.site" :id="`${uid}-${request.id}-site`" class="site" data-secret-request-site>To sign in to <code>{{ request.site }}</code>
        <span v-if="warningFor(request)" class="warning" data-secret-request-warning>{{ warningFor(request) }}</span></p>
      <p v-if="request.purpose" :id="`${uid}-${request.id}-purpose`" class="purpose">{{ request.purpose }}</p>
      <p v-if="!canAnswer(request)" data-secret-request-watching>{{ request.owner || 'The owner' }} or a collaborator can enter it.</p>
      <template v-else>
      <ul v-if="storedFor(request).length" class="stored" aria-label="Stored secrets with this name">
        <li v-for="secret in storedFor(request)" :key="secret.id"><span :id="`${uid}-${request.id}-${secret.id}`" data-secret-request-source>Stored: {{ describe(secret) }}<template v-if="request.site"><br>{{ siteMissing(request, secret) ? 'Not allowed on this website. Allowed on' : 'Allowed on' }} <template v-for="(site, i) in secret.sites" :key="site"><template v-if="i">, </template><code>{{ site }}</code></template></template></span>
          <button type="button" :disabled="!!busy" :aria-describedby="`${uid}-${request.id}-${secret.id}`" data-secret-request-stored @click="provide(request, secret)">{{ siteMissing(request, secret) ? 'Allow this website and use it' : 'Use the stored one' }}</button></li>
      </ul>
      <label :for="`${uid}-${request.id}-value`">{{ storedFor(request).length ? 'Or a new value' : 'Value' }}</label>
      <SecretValueField :id="`${uid}-${request.id}-value`" v-model="values[request.id]" :delivery="request.delivery" :disabled="busy === request.id"
        :aria-describedby="`${uid}-${request.id}${request.site ? ` ${uid}-${request.id}-site` : ''}${request.purpose ? ` ${uid}-${request.id}-purpose` : ''} ${uid}-${request.id}-hint`" data-secret-request-value />
      <template v-if="storedFor(request).length">
        <label :for="`${uid}-${request.id}-as`">Save the new value as</label>
        <select :id="`${uid}-${request.id}-as`" v-model="replaces[request.id]" :disabled="!!busy" data-secret-request-replace>
          <option :value="undefined">A new secret, for this session</option>
          <option v-for="secret in storedFor(request)" :key="secret.id" :value="secret.id">Replace everywhere{{ siteMissing(request, secret) ? ' and allow this website' : '' }}: {{ describe(secret) }}</option>
        </select>
      </template>
      <label v-if="request.site && owns && !replaces[request.id]" class="any"><input v-model="anyFields[request.id]" type="checkbox" :disabled="!!busy" data-secret-request-any-field />
        <span>Also type it into normal text fields, for example a user name. Pages show what is in them.</span></label>
      <template v-if="request.site">
        <p :id="`${uid}-${request.id}-hint`" class="hint">Goes to {{ owns ? 'your secrets' : `${request.owner}’s secrets` }}, not into the conversation. The agent gets only its name{{ owns ? '' : `, and ${request.owner} sees that you entered it` }}.</p>
        <BrowserGrantNotice />
      </template>
      <p v-else :id="`${uid}-${request.id}-hint`" class="hint">Goes to {{ owns ? 'your secrets' : `${request.owner}’s secrets` }} and to this session as <code>{{ secretPlace(request) }}</code>, not into the conversation. The agent can read it{{ owns ? '' : `, and ${request.owner} sees that you entered it` }}.</p>
      <!-- Stays at the lower edge while the rest scrolls: a file field and a phone's keyboard leave
           no room for both. -->
      <div class="foot">
      <p v-if="errors[request.id]" class="err" role="alert" data-secret-request-error>{{ errors[request.id] }}</p>
      <p v-if="request.site" :id="`${uid}-${request.id}-allows`" class="allows" data-secret-request-allows>
        <template v-if="replaced(request)">Replaces <code>{{ request.name }}</code> in every session that uses it. </template>
        <template v-else>Saves <code>{{ request.name }}</code> {{ owns ? '' : `in ${request.owner}’s secrets ` }}for this session only. </template>
        <template v-if="replaced(request) && !siteMissing(request, replaced(request))">Already allowed on <code>{{ request.site }}</code></template>
        <template v-else>Allows <code>{{ request.site }}</code></template><template v-if="anyFields[request.id] && !replaced(request)">, also in normal text fields</template><b v-if="warningFor(request)"> Check this address.</b></p>
      <div class="actions">
        <button type="submit" class="primary" :disabled="!canSave(request)" :aria-describedby="request.site ? `${uid}-${request.id}-allows` : `${uid}-${request.id}`" data-secret-request-save>{{ busy === request.id ? 'Saving…' : request.site ? replaced(request) && !siteMissing(request, replaced(request)) ? 'Replace the value' : 'Save and allow this website' : 'Give it to the agent' }}</button>
        <button type="button" :disabled="!!busy" :aria-describedby="`${uid}-${request.id}`" data-secret-request-refuse @click="refuse(request)">Refuse</button>
        <a v-if="owns" :href="link(request)" data-secret-request-add>Open in Settings</a>
      </div>
      </div>
      </template>
    </form>
    <div v-if="outcome" class="request outcome" role="group" aria-label="Result" tabindex="-1" data-secret-outcome>
      <div class="told">
        <span v-if="outcome.by"><b>{{ outcome.mine ? 'You' : outcome.by }}</b> {{ outcome.refused ? 'refused' : 'entered' }} the secret <code>{{ outcome.name }}</code>.<template v-if="!outcome.mine || outcome.refused">{{ ` ${fate}` }}</template></span>
        <span v-else-if="outcome.closed">The agent stopped waiting for <code>{{ outcome.name }}</code>. {{ fate }}</span>
        <span v-else-if="outcome.delivery === 'file'"><b>{{ outcome.name }}</b> is stored. The agent finds it as <code>{{ secretPlace(outcome) }}</code> within about a minute.</span>
        <span v-else-if="outcome.delivery === 'browser'"><b>{{ outcome.name }}</b> is stored. AgentHub types it on <code>{{ outcome.site }}</code> when the agent asks for it.</span>
        <span v-else-if="outcome.restartRequired"><b>{{ outcome.name }}</b> is stored. The agent gets <code>{{ secretPlace(outcome) }}</code> {{ owns ? 'at its next start' : 'once the owner restarts the session' }}.</span>
        <span v-else><b>{{ outcome.name }}</b> is stored. The agent has it as <code>{{ secretPlace(outcome) }}</code>.</span>
        <button type="button" class="close" aria-label="Close" data-secret-outcome-close @click="dismiss">×</button>
      </div>
      <SecretRestartNote v-if="outcome.restartRequired && owns" brief :session="restartSession" @restarted="outcome = null; emit('restarted', $event)" />
    </div>
    <div v-if="notices.length" class="request outcome" role="group" aria-label="Answered by others" tabindex="-1" data-secret-notices>
      <div class="told">
        <ul><li v-for="row in notices" :key="row.id" data-secret-notice><b>{{ row.answeredBy }}</b> {{ what(row) }} the secret <code>{{ row.name }}</code> <span class="when">· {{ when(row) }}</span></li></ul>
        <button type="button" class="close" aria-label="Close" data-secret-notices-close @click="closeNotices">×</button>
      </div>
    </div>
    <div v-if="earlier.length && (requests.length || outcome || notices.length || recordShown)" class="record">
    <details ref="record" class="earlier" data-secret-earlier>
      <summary>Earlier secret requests ({{ earlier.length }})</summary>
      <ul><li v-for="row in earlier" :key="row.id"><code>{{ row.name }}</code>: {{ row.answeredBy ? `${what(row)} by ${isMine(row) ? 'you' : row.answeredBy}` : 'nobody answered in time' }}<template v-if="row.cleanupPending">; a late entry is still being removed from the session</template> <span v-if="when(row)" class="when">· {{ when(row) }}</span></li></ul>
    </details>
      <button v-if="recordShown" type="button" class="close" aria-label="Close" data-secret-record-close @click="closeRecord">×</button>
    </div>
  </div>
</template>

<style scoped>
.secret-requests { flex: none; box-sizing: border-box; width: 100%; max-width: 904px; max-height: 60%; margin: 0 auto; padding: 6px 32px 0; overflow-y: auto; scroll-padding-bottom: 72px; }
/* Keep the consent notes above the sticky actions when the phone has room. */
.secret-requests:has([data-secret-request-site]):not(.tall) { max-height: 80%; }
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
ul { margin: 0; padding: 0; list-style: none; }
.stored li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; overflow-wrap: anywhere; }
.stored li + li { margin-top: 6px; }
.request select { width: 100%; min-height: 36px; background: var(--input); color: var(--text); text-overflow: ellipsis; }
.count, .when { font-weight: 400; }
.foot { position: sticky; z-index: 1; bottom: 0; display: flex; flex-direction: column; gap: 6px; margin-block: -4px -14px; padding-block: 4px 14px; border-radius: 0 0 16px 16px; background: var(--ask); }
.secret-requests.tall { max-height: 100%; } .secret-requests.flow .foot { position: static; }
.told li { overflow-wrap: anywhere; }
.record { display: flex; align-items: flex-start; gap: 12px; }
.record .close { flex: none; width: 36px; min-height: 36px; padding: 0; border: 0; background: none; color: inherit; font-size: 20px; line-height: 1; }
.earlier { flex: 1; min-width: 0; margin: 0 0 6px; padding-inline: 16px; color: var(--muted); font-size: 13px; } .earlier summary { min-height: 28px; line-height: 28px; cursor: pointer; }
label { margin: 0; color: inherit; font-size: 14px; font-weight: 600; }
.request :deep(:is(input, textarea)) { background: var(--input); color: var(--text); }
.request :deep(textarea) { height: 110px; min-height: 66px; }
.request :deep(.meta:not(.over)) { color: inherit; }
.hint { font-size: 13px; }
/* An address is compared character by character: no ligatures for :// and --. */
.site code, .stored code, .allows code { font-variant-ligatures: none; }
.site { overflow-wrap: anywhere; } .site code { font-size: 1em; font-weight: 600; }
.warning { display: block; margin-top: 4px; font-weight: 600; }
.allows { font-size: 13px; overflow-wrap: anywhere; } .allows code { font-size: 1em; font-weight: 600; }
.any { display: flex; align-items: center; gap: 8px; min-height: 32px; font-weight: 400; cursor: pointer; }
.request .any input { flex: none; width: 18px; height: 18px; min-height: 18px; margin: 0; }
.err { max-height: 4.5em; overflow-y: auto; color: var(--danger); overflow-wrap: anywhere; }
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
  :global(:root[data-keyboard-open] .secret-requests .request textarea) { height: 66px; }
}
@media (pointer: coarse), (max-width: 760px) {
  .request button, .request :deep(button), .actions a { min-height: 44px; }
  .actions button { padding-inline: 11px; } .any { min-height: 44px; }
  .actions { gap: 6px; }
  .request .close { width: 44px; } .record .close { width: 44px; min-height: 44px; } .request select { min-height: 44px; font-size: 16px; } .earlier summary { min-height: 44px; line-height: 44px; }
  .actions a { display: inline-flex; align-items: center; box-sizing: border-box; }
  /* Below 16 px iOS zooms the page into the field and leaves it there. */
  .request :deep(:is(input, textarea)) { min-height: 44px; font-size: 16px; }
}
</style>
