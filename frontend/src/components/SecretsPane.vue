<script setup>
import { useProgressWarnings } from '../lib/progress-warning.js'
// Settings → Secrets (docs/session-secrets.md): named strings a session receives as environment
// variables or files in ~/.secrets. Write-only like every credential here: the list shows name,
// delivery and description, and a stored value is never sent back to fill a field.
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { api } from '../api.js'
import { DELIVERIES, MAX_SECRET_BYTES, deliveryLabel, deliveryOf, parseSites, secretValueBytes, provenanceLabel, secretPlace, secretUsage, sessionHref, deliveryError, requestConflict } from '../lib/secrets.js'
import SecretRestartNote from './SecretRestartNote.vue'
import ProjectSettingsDialog from './ProjectSettingsDialog.vue'
import SecretValueField from './SecretValueField.vue'
import BrowserSiteFields from './BrowserSiteFields.vue'

const progress = useProgressWarnings()
const props = defineProps({
  // A form to open on arrival — name, delivery and purpose an agent asked for; the value is
  // always typed here, never handed in.
  prefill: { type: Object, default: null }
})
const emit = defineEmits(['saved'])

const secrets = ref([])
const loaded = ref(false)
const loadError = ref('')
// A delete the hub could not finish in every session's copy (#303). The secret is already gone
// from the list, so the retry has to live here: repeating the delete repeats the copy rewrite.
const pendingDelete = ref(null)
// null = no form open; otherwise the draft, with `existing` set when an entry is being edited.
const draft = ref(null)
const busy = ref(false)
const error = ref('')
// Inline two-step remove (no confirm() popup): the first click arms, the second removes.
const confirming = ref('')
const valueField = ref(null)
// Open requests of the owner's sessions, the one being answered, and what answering gave.
const requests = ref([])
const answering = ref(null)
const granted = ref(null)
const restartArmed = ref(false)
const restartBusy = ref(false)
// Shown in the granted banner: the form with its own error is closed by then.
const restartError = ref('')
// The owner's sessions and projects: where each secret is used (#254), and which running sessions
// still have variables from before a change made here (#255). Re-read after every save and
// removal, since both answers change with it.
const sessions = ref([])
const projects = ref([])
const changedHere = ref(false)
async function loadReach() {
  // Each on its own: a failed project list must not also hide which sessions need a restart.
  // Either failing leaves the list shown without that part of its reach.
  const quietly = (read, use) => Promise.resolve().then(read).then(use, () => {})
  await Promise.all([
    // A session someone shared with the owner holds its own owner's secrets, not these.
    quietly(() => api.listSessions(), listed => { sessions.value = (listed || []).filter(s => !s.sharedBy) }),
    quietly(() => api.listProjects(), list => { projects.value = list || [] })
  ])
}
// Only after a change on this page: before one, nothing this page did needs a restart.
const pendingRestart = computed(() => !changedHere.value ? [] : sessions.value.filter(s => s.secretsWithdrawn || s.scheduleSecretsOutdated || s.secretsPendingRestart
  && !(granted.value?.restartRequired && granted.value.sessionId === s.id)))
const usage = computed(() => Object.fromEntries(secrets.value.map(secret =>
  [secret.id, secretUsage(secret.id, sessions.value, projects.value)])))
async function afterChange() {
  changedHere.value = true
  await loadReach()
}
// Session links stay inside the app: App.vue reads the address on popstate.
function openSession(id) {
  window.history.pushState({}, '', sessionHref(id))
  window.dispatchEvent(new PopStateEvent('popstate'))
}
// A project has no page of its own; its secret selection is what a link from here is for.
const projectDialog = ref(null)
// The second click removes it from everything listed under it; the button says how much that is.
function removeLabel(secret) {
  const n = usage.value[secret.id]?.sessions.length || 0
  return n ? `Really remove? ${n} session${n === 1 ? '' : 's'} lose${n === 1 ? 's' : ''} it` : 'Really remove?'
}
async function projectSaved() {
  projectDialog.value = null
  await afterChange()
}

const editing = computed(() => !!draft.value?.existing)
// Names are not unique (#253): a second secret under a name is fine until one session would
// receive both, which the session and project dialogs check. Said here so the owner is not
// surprised by that refusal later.
const sameName = (a, b) => a.id !== b.id && a.name === b.name && a.delivery === b.delivery
const namesakes = computed(() => !draft.value ? [] : secrets.value.filter(s =>
  sameName(s, { id: draft.value.existing, name: draft.value.name.trim(), delivery: draft.value.delivery })))
const hasNamesake = secret => secrets.value.some(other => sameName(other, secret))
// An answer to a request without the website asked for would only make the agent ask again.
const sitesReady = computed(() => draft.value?.delivery !== 'browser' || parseSites(draft.value.sites).length > 0)
const canSave = computed(() => !!draft.value && sitesReady.value && !busy.value && draft.value.name.trim().length > 0
  && (editing.value || draft.value.value.length > 0) && secretValueBytes(draft.value.value) <= MAX_SECRET_BYTES)

async function load() {
  loadError.value = ''
  try { secrets.value = (await api.listSecrets()) || [] }
  catch (e) { loadError.value = String(e.message || e) }
  finally { loaded.value = true }
}

// `asked`: what an agent wants, kept while the owner chooses between a new and a stored secret.
function open(base = {}, { asked = null, value = '' } = {}) {
  error.value = ''
  draft.value = {
    name: base.name || '',
    delivery: deliveryOf(base.delivery),
    // What the owner saves is what they see here: the website asked for is in the list, not added later.
    sites: [...new Set([...(base.sites || []), ...(asked?.site ? [asked.site] : [])])].join('\n'),
    anyField: Boolean(base.anyField),
    description: base.description || '',
    value,
    existing: base.id || null,
    asked
  }
  nextTick(() => valueField.value?.focus?.())
}

function close() {
  draft.value = null
  error.value = ''
  answering.value = null
}

async function loadRequests() {
  try { requests.value = (await api.listSecretRequests()) || [] } catch { /* older backend */ }
}

// A request always starts as a new secret, also when one is stored under its name: that one can belong
// to something else, and a value typed into it would replace it wherever it is used (#827). The stored
// ones are offered by name, and what was typed survives the choice either way.
const openFor = base => open(base, { asked: base })
const storedForAsked = computed(() => !draft.value?.asked ? [] : secrets.value.filter(s =>
  s.name === String(draft.value.asked.name || '') && s.delivery === deliveryOf(draft.value.asked.delivery)))
// A stored one keeps its description: that is where a secret somebody else entered says so.
const choose = base => open(base, { asked: draft.value.asked, value: draft.value.value })

function answer(request) {
  granted.value = null
  answering.value = request
  openFor({ name: request.name, delivery: request.delivery, description: request.purpose, site: request.site })
}

async function refuse(request) {
  try { await api.refuseSecretRequest(request.id) } catch (e) { loadError.value = requestConflict(e) || String(e.message || e) }
  if (answering.value?.id === request.id) close()
  await loadRequests()
}

// A variable only reaches a container started after the grant. Pausing uploads the session's
// state first, and resuming continues the same conversation, so this is the restart the
// owner confirms — never one the page does on its own.
async function restartSession() {
  const { sessionId: id, paused: alreadyPaused } = granted.value
  if (!alreadyPaused) {
    if (!restartArmed.value) { restartArmed.value = true; return }
    if (!await progress.confirm(id, 'Restart')) { restartArmed.value = false; return }
  }
  // Another request may have been opened meanwhile, which replaces the banner.
  const update = change => { if (granted.value?.sessionId === id) granted.value = { ...granted.value, ...change } }
  let paused = !!alreadyPaused
  restartBusy.value = true
  restartError.value = ''
  try {
    if (!paused) {
      if (await progress.saveBefore('Restart', version => version ? api.pauseSession(id, version) : api.pauseSession(id)) === null) return
      // Remembered so that a retry only starts the session instead of pausing it again.
      paused = true
      update({ paused })
    }
    await api.resumeSession(id)
    update({ paused: false, restartRequired: false, restarted: true })
  } catch (e) {
    const reason = String(e.message || e)
    restartError.value = paused ? `The session is paused, but it could not be started again: ${reason}` : reason
  } finally {
    restartBusy.value = false
    restartArmed.value = false
  }
}

async function save() {
  if (!canSave.value) return
  busy.value = true
  error.value = ''
  try {
    const secret = {
      // The id, not the name, says which secret this is: two may share a name, and a rename
      // keeps the id, so every project and session selection keeps pointing at it.
      id: draft.value.existing || undefined,
      name: draft.value.name.trim(),
      delivery: draft.value.delivery,
      // Omitted on an edit with the field left empty: the stored value is kept.
      value: draft.value.value.length ? draft.value.value : null,
      description: draft.value.description.trim() || null,
      ...(draft.value.delivery === 'browser' && { sites: parseSites(draft.value.sites), anyField: draft.value.anyField })
    }
    let saved
    if (answering.value) {
      // One call stores and grants (#330). Before, the value was stored first and a refused grant
      // left it stored, the session without it and the request open, with the error shown in a
      // form that saving had already closed. Now the form stays open with the error and the
      // typed value until the hub has granted.
      const request = answering.value
      const grant = await api.provideSecretRequest(request.id, secret)
      saved = { id: grant.secretId, name: grant.name, delivery: grant.delivery }
      answering.value = null
      granted.value = { ...grant, sessionId: request.sessionId, sessionTitle: request.sessionTitle }
      restartArmed.value = false
      restartError.value = ''
      dropRequestFromUrl()
    } else {
      saved = await api.upsertSecret(secret)
    }
    // The typed value is not kept around in the page once it is stored.
    draft.value = null
    await Promise.all([load(), loadRequests(), afterChange()])
    emit('saved', saved)
  } catch (e) {
    error.value = deliveryError(e) || String(e.message || e)
    // The hub may have stored the new value although the answer did not stand.
    if (answering.value && e.body?.replaced) await load()
  } finally {
    busy.value = false
  }
}

async function remove(secret) {
  if (confirming.value !== secret.id) { confirming.value = secret.id; return }
  confirming.value = ''
  await deleteSecret(secret)
}

async function deleteSecret(secret) {
  pendingDelete.value = null
  try { await api.deleteSecret(secret.id); await Promise.all([load(), afterChange()]) }
  catch (e) {
    if (e.code === 'secret_copies_pending') {
      pendingDelete.value = { id: secret.id, name: secret.name, message: String(e.message || e) }
      await load()
    } else loadError.value = String(e.message || e)
  }
}

// The link in the notification carries the request; once answered it is taken off the address,
// so a reload does not offer to answer it again.
function requestFromUrl() {
  try { return new URLSearchParams(window.location.search).get('request') } catch { return null }
}
function dropRequestFromUrl() {
  try {
    if (!requestFromUrl()) return
    const url = new URL(window.location.href)
    url.searchParams.delete('request')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  } catch { /* not in a browser */ }
}

onMounted(async () => {
  await Promise.all([load(), loadRequests(), loadReach()])
  const requested = requestFromUrl()
  if (requested) {
    let request = requests.value.find(r => r.id === requested)
    if (!request) { try { request = await api.getSecretRequest(requested) } catch { request = null } }
    if (request && request.status === 'pending') answer(request)
    else if (request) loadError.value = 'This request has already been answered.'
  } else if (props.prefill) {
    openFor(props.prefill)
  }
})
watch(() => props.prefill, prefill => { if (prefill) openFor(prefill) })
</script>

<template>
  <div class="secrets-pane" data-secrets-pane>
    <h3>Secrets</h3>
    <p class="note">Named values a session receives without them passing through the conversation: as an
      environment variable, as a file in <code>~/.secrets</code>, or typed into the browser. A project selects which of them its
      sessions get, and a session can narrow that. Values are write-only, and masked in uploaded
      scrollback, transcripts and chat messages.</p>

    <section v-if="requests.length" class="card requests" data-secret-requests>
      <h4>Asked for by your sessions</h4>
      <ul class="list">
        <li v-for="request in requests" :key="request.id" class="row" :data-secret-request-row="request.id">
          <code class="name">{{ request.name }}</code>
          <span class="pill">{{ deliveryLabel(request.delivery) }}</span>
          <span class="desc">{{ request.sessionTitle || request.sessionId }}<template v-if="request.site"> · <code class="site">{{ request.site }}</code></template><template v-if="request.purpose"> — {{ request.purpose }}</template></span>
          <span class="actions">
            <button type="button" class="primary" data-secret-request-answer @click="answer(request)">Add it</button>
            <button type="button" data-secret-request-refuse @click="refuse(request)">Refuse</button>
          </span>
        </li>
      </ul>
    </section>

    <SecretRestartNote v-for="session in pendingRestart" :key="session.id" :session="session" named
      @restarted="loadReach" />

    <div v-if="granted" class="granted" data-secret-granted>
      <b>{{ granted.name }}</b> is now available to “{{ granted.sessionTitle || granted.sessionId }}”
      <template v-if="granted.delivery === 'file'">as <code>~/.secrets/{{ granted.name }}</code> (within about a minute).</template>
      <template v-else-if="granted.delivery === 'browser'">by its name; AgentHub types it into the browser.</template>
      <template v-else-if="granted.restarted">as <code>${{ granted.name }}</code> — the session is restarting.</template>
      <template v-else-if="granted.restartRequired">as <code>${{ granted.name }}</code> from its next start.
        <button type="button" class="restart" :class="{ armed: restartArmed }" :disabled="restartBusy" data-secret-restart
          @click="restartSession">{{ restartBusy ? 'Restarting…' : granted.paused ? 'Start it again' : restartArmed ? 'Really restart the session?' : 'Restart it now' }}</button>
      </template>
      <template v-else>as <code>${{ granted.name }}</code>.</template>
      <p v-if="restartError" class="err" role="alert" data-secret-restart-error>{{ restartError }}</p>
    </div>

    <section class="card">
      <ul class="list" data-secret-list>
        <li v-if="loaded && !secrets.length && !loadError" class="empty" data-secret-empty>No secrets stored.</li>
        <li v-for="secret in secrets" :key="secret.id" class="row" :data-secret="secret.name">
          <code class="name">{{ secret.name }}</code>
          <small v-if="hasNamesake(secret)" class="id" :data-secret-id="secret.id">{{ secret.id }}</small>
          <span class="pill">{{ deliveryLabel(secret.delivery) }}</span>
          <span v-if="secret.description" class="desc">{{ secret.description }}</span>
          <span v-if="secret.sites?.length" class="desc" data-secret-row-sites>on <template v-for="(site, i) in secret.sites" :key="site"><template v-if="i">, </template><code class="site">{{ site }}</code></template>{{ secret.anyField ? ', also in text fields' : '' }}</span>
          <span v-if="secret.notice" class="desc notice" data-secret-notice>{{ secret.notice }}</span>
          <span class="actions">
            <button type="button" data-secret-edit @click="open(secret)">Change</button>
            <button v-if="confirming === secret.id" type="button" class="ghost" data-secret-keep @click="confirming = ''">Keep</button>
            <button type="button" class="del" :class="{ armed: confirming === secret.id }" data-secret-remove
              :aria-label="`Remove the secret ${secret.name}`" @click="remove(secret)">{{ confirming === secret.id ? removeLabel(secret) : 'Remove' }}</button>
          </span>
          <div class="reach" :data-secret-usage="secret.id">
            <template v-if="usage[secret.id]?.projects.length || usage[secret.id]?.sessions.length">
              <span v-if="usage[secret.id].projects.length" class="group">Projects:
                <template v-for="(project, i) in usage[secret.id].projects" :key="project.id"><template v-if="i">, </template><button
                  type="button" class="link" :data-usage-project="project.id" :title="`Change which secrets “${project.name}” selects`"
                  @click="projectDialog = project">{{ project.name }}</button></template>
              </span>
              <span v-if="usage[secret.id].sessions.length" class="group">Sessions:
                <template v-for="(use, i) in usage[secret.id].sessions" :key="use.session.id"><template v-if="i">, </template><a
                  :href="sessionHref(use.session.id)" :data-usage-session="use.session.id" :data-usage-provenance="use.provenance"
                  @click.prevent="openSession(use.session.id)">{{ use.session.title || use.session.id }}</a> <span
                  class="how">({{ provenanceLabel(use, projects) }}<template v-if="use.inheritToChildren && use.provenance !== 'project'">, passed to child sessions</template>)</span></template>
              </span>
            </template>
            <span v-else class="unused" data-secret-unused>Not used by any project or session.</span>
          </div>
        </li>
      </ul>
      <ProjectSettingsDialog v-if="projectDialog" :project="projectDialog" @close="projectDialog = null" @updated="load(); afterChange()" @saved="projectSaved" />
      <p v-if="loadError" class="err" data-secret-load-error>{{ loadError }}</p>
      <div v-if="pendingDelete" class="err" role="alert" data-secret-delete-pending>
        “{{ pendingDelete.name }}” is removed from your secrets, but {{ pendingDelete.message }}
        <button type="button" data-secret-delete-retry @click="deleteSecret(pendingDelete)">Retry</button>
      </div>

      <div v-if="draft" class="form" data-secret-form>
        <p v-if="answering" class="answering" data-secret-answering>For “{{ answering.sessionTitle || answering.sessionId }}”,
          which asked for it<template v-if="answering.purpose">: {{ answering.purpose }}</template>. Saving gives it to that session only.</p>
        <p v-if="draft.asked && editing" class="answering" data-secret-replaces>This is the stored secret. Without a new value it stays as it is; a new value replaces it wherever it is used.
          <button type="button" data-secret-separate @click="choose(draft.asked)">Store a separate secret instead</button></p>
        <ul v-else-if="storedForAsked.length" class="answering stored" aria-label="Stored secrets with this name">
          <li v-for="secret in storedForAsked" :key="secret.id">Already stored: <span :id="`stored-${secret.id}`">{{ secret.description || 'no description' }}<template v-if="storedForAsked.length > 1"> ({{ secret.id }})</template></span>
            <button type="button" :aria-describedby="`stored-${secret.id}`" data-secret-use-stored @click="choose(secret)">Use or replace this one</button></li>
        </ul>
        <div class="grid">
          <div class="field">
            <label for="secret-name">Name</label>
            <input id="secret-name" v-model="draft.name" data-secret-name autocomplete="off" spellcheck="false"
              :placeholder="{ file: 'service-account.json', browser: 'shop-login' }[draft.delivery] || 'DEPLOY_TOKEN'" />
          </div>
          <div class="field">
            <label for="secret-delivery">Delivered as</label>
            <select id="secret-delivery" v-model="draft.delivery" data-secret-delivery>
              <option v-for="d in DELIVERIES" :key="d.value" :value="d.value">{{ d.label }}</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="secret-value">Value <span v-if="editing" class="dim">— leave empty to keep the stored value</span></label>
          <SecretValueField id="secret-value" ref="valueField" v-model="draft.value" :delivery="draft.delivery" data-secret-value />
        </div>
        <BrowserSiteFields v-if="draft.delivery === 'browser'" id="secret" v-model:sites="draft.sites" v-model:any-field="draft.anyField"
          :asked="draft.asked?.site" :allowed="storedForAsked.flatMap(s => s.sites || [])" />
        <div class="field">
          <label for="secret-description">What it is for <span class="dim">— optional, shown to you and in the session dialog</span></label>
          <input id="secret-description" v-model="draft.description" data-secret-description autocomplete="off" />
        </div>
        <small>Variable names are letters, digits and <code>_</code>; names the session runtime sets itself
          (<code>AGENTHUB_*</code>, <code>HOME</code>, <code>PATH</code>, provider variables such as
          <code>ANTHROPIC_*</code>) are refused. File names may not start with a dot. Up to 16 KiB each.
          A running session gets a changed file within about a minute, a changed variable at its next start;
          a renamed secret keeps its id, so every project and session that has it keeps it under the new name.</small>
        <p v-if="namesakes.length && !storedForAsked.length" class="namesake" data-secret-namesake>Also stored as <code>{{ secretPlace(draft) }}</code>:
          {{ namesakes.map(s => s.description ? `${s.description} (${s.id})` : s.id).join(", ") }}. That is fine as long as no
          session receives both; the session and project dialogs refuse a choice that would.</p>
        <p v-if="error" class="err" role="alert" data-secret-error>{{ error }}</p>
        <div class="buttons">
          <button type="button" class="primary" data-secret-save :disabled="!canSave" @click="save">{{ busy ? 'Saving…' : editing ? 'Save' : 'Add secret' }}</button>
          <button type="button" data-secret-cancel @click="close">Cancel</button>
        </div>
      </div>
      <button v-else type="button" class="add" data-secret-add @click="open()">+ Add secret</button>
    </section>
  </div>
</template>

<style scoped>
.secrets-pane { max-width: 760px; }
.secrets-pane .add { min-height: var(--composer-hit); }
.note { margin: 0 0 16px; color: var(--muted-2); font-size: 12px; line-height: 1.5; }
.note code, small code { font-family: var(--mono); font-size: 11px; color: var(--muted); }
.card { padding: 16px 18px; }
.list { list-style: none; margin: 0 0 12px; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.empty { color: var(--muted); font-size: 12px; padding: 4px 0; }
.row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; }
.name { font-family: var(--mono); font-size: 12px; color: var(--text); overflow-wrap: anywhere; }
.pill { padding: 1px 6px; border: 1px solid var(--border-2); border-radius: 4px; color: var(--muted-3); font-size: 11px; font-weight: 700; }
.desc { color: var(--muted-2); font-size: 12px; min-width: 0; overflow-wrap: anywhere; }
.notice { color: var(--warn); }
.site { font-family: var(--mono); font-size: 12px; font-variant-ligatures: none; }
.id { color: var(--faint); font-family: var(--mono); font-size: 11px; }
.reach { flex-basis: 100%; color: var(--muted-3); font-size: 12px; line-height: 1.6; }
.reach .group + .group { margin-left: 12px; }
.reach a, .reach .link { color: var(--accent); text-decoration: none; }
.reach a:hover, .reach .link:hover { text-decoration: underline; }
.reach .link { width: auto; padding: 0; border: 0; background: none; font: inherit; cursor: pointer; }
.reach .how { color: var(--faint); }
.unused { color: var(--faint); }
.namesake { margin: 0 0 10px; color: var(--warn); font-size: 12px; line-height: 1.5; }
.namesake code { font-family: var(--mono); font-size: 11px; }
.actions { margin-left: auto; display: flex; gap: 6px; }
.actions button { padding: 4px 10px; font-size: 12px; }
.del { color: var(--danger); border-color: var(--border); }
.del:hover, .del.armed { border-color: var(--danger); }
.form { border-top: 1px solid var(--border); padding-top: 14px; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 12px; }
.dim { color: var(--faint); font-weight: 400; }
small { display: block; margin: 0 0 10px; color: var(--muted-3); font-size: 11px; line-height: 1.4; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; margin: 6px 0; }
.buttons { display: flex; gap: 10px; }
.requests { margin-bottom: 14px; border-color: var(--warn); }
.requests h4 { margin: 0 0 10px; font-size: 13px; }
.answering { margin: 0 0 10px; color: var(--muted); font-size: 12px; line-height: 1.5; }
.stored { padding: 0; list-style: none; } .stored li + li { margin-top: 6px; } .stored button { margin-left: 6px; }
.granted { margin: 0 0 14px; padding: 10px 12px; border: 1px solid var(--ok); border-radius: 10px; font-size: 13px; color: var(--text); }
.granted code { font-family: var(--mono); font-size: 12px; }
.restart { margin-left: 8px; padding: 3px 10px; font-size: 12px; }
.restart.armed { border-color: var(--warn); color: var(--warn); }
.add { border: 0; background: none; color: var(--muted); font-size: 12px; font-weight: 600; padding: 4px 0; }
.add:hover { color: var(--accent); background: none; }
@media (hover: none), (pointer: coarse), (max-width: 760px) { .restart { min-height: 44px; } }
@media (max-width: 760px) {
  .grid { grid-template-columns: 1fr; }
  .buttons button, .actions button, .answering button, .field > input, .field > select { min-height: 44px; }
}
</style>
