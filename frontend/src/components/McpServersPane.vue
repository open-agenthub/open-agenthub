<script setup>
import ActionDialog from './ActionDialog.vue'
import McpEntryForm from './McpEntryForm.vue'
import { computed, nextTick, ref, onMounted } from 'vue'
import { MCP_CUT_OFF } from '../lib/project-mcp.js'
import { api } from '../api.js'
import { hasLiteralMcpValues } from '../lib/mcp-literals.js'
import { mcpNameProblem, sameNameInSession } from '../lib/mcp-names.js'
import { configOf, createDraft, showForm, showJson, textOf, untouched, validate } from '../lib/mcp-draft.js'
import { MAX_SNIPPET, readSnippet, toFillIn } from '../lib/mcp-entry.js'
import LibraryShareControls from './LibraryShareControls.vue'

// Personal MCP library (mode=personal) or admin org catalog (mode=org).
// Own / org entries are editable; personal entries shared by others are read-only.
const actionDialog = ref(null)
const props = defineProps({
  isAdmin: { type: Boolean, default: false },
  mode: { type: String, default: 'personal' } // 'personal' | 'org'
})

const isOrg = computed(() => props.mode === 'org')

const items = ref([])
const loading = ref(true)
const error = ref('')

async function load() {
  loading.value = true
  error.value = ''
  try {
    items.value = isOrg.value ? await api.adminMcpServers() : await api.mcpServers()
  } catch (e) { error.value = String(e.message || e) }
  finally { loading.value = false }
}
onMounted(load)

const formOpen = ref(false)
const editingId = ref(null)
// One draft for every server being entered: a pasted configuration can hold several. An API entry is the
// hub's own kind and has its fields in `form`; its name and description are those of the draft.
const drafts = ref([createDraft()])
const at = ref(0)
const draft = computed(() => drafts.value[at.value])
const isApi = ref(false)
const form = ref(emptyForm())
const formError = ref('')
const saving = ref(false)
const card = ref(null)
const addButton = ref(null)
const pasted = ref('')
const pasteNote = ref({ error: '', text: '', waiting: null })
const savedName = computed(() => items.value.find(item => item.id === editingId.value)?.name)
const nameProblem = computed(() => mcpNameProblem(draft.value.name, savedName.value) || draft.value.errors.name || '')
const nameTwin = computed(() => nameProblem.value ? null : sameNameInSession(draft.value.name,
  [...items.value, ...drafts.value.filter((_, index) => index !== at.value)], editingId.value))
const chosen = computed(() => drafts.value.filter(one => one.include))
const tab = computed(() => isApi.value ? 'api' : draft.value.view === 'json' ? 'json' : draft.value.form.via)
const literalWarning = 'This raw entry contains literal header or environment values. When shared, it is delivered as written: recipients cannot see these values in the UI, but their agents can read them from the session MCP config. Use an API entry or a secret reference supported by your agent instead.'
const stored = computed(() => `Stored as written in ${isOrg.value ? 'the organization catalog' : 'your library'}. The agent of every session with this server can read the values, and so can the agents of people you share it with.`)

function emptyForm() { return { specUrl: '', specType: 'auto', baseUrl: '', secret: '' } }

function openWith(list, api = false) {
  drafts.value = list
  at.value = 0
  isApi.value = api
  form.value = emptyForm()
  formError.value = ''
  pasted.value = ''
  pasteNote.value = { error: '', text: '', waiting: null }
  formOpen.value = true
}
function openCreate() {
  editingId.value = null
  openWith([createDraft()])
}

function choose(kind) {
  formError.value = ''
  if (kind === 'api') isApi.value = true
  else if (kind === 'json') { isApi.value = false; showJson(draft.value) }
  // Not shown as a form: the reason stands at the JSON.
  else if (showForm(draft.value, kind)) isApi.value = false
}

// Read when it is pasted, without a request and without starting anything. What was entered before is
// replaced only when the person says so.
// Not the paste event: it comes before the browser has put the text into the field.
function onPasted(event) {
  if (!['insertFromPaste', 'insertFromDrop'].includes(event.inputType)) return
  pasted.value = event.target.value
  readPasted()
}
function readPasted() {
  const found = readSnippet(pasted.value)
  pasteNote.value = { error: found.error, text: '', waiting: null }
  if (found.error || !found.servers.length) return
  if (drafts.value.length === 1 && untouched(draft.value) && !isApi.value) take(found)
  else pasteNote.value.waiting = found
}
async function take(found) {
  drafts.value = found.servers.map(server => createDraft({ name: server.name, config: server.config }))
  at.value = 0
  isApi.value = false
  formError.value = ''
  pasted.value = ''
  const count = found.servers.length
  const renamed = found.servers.filter(server => server.givenName && server.givenName !== server.name).map(server => `“${server.givenName}” is now “${server.name}”.`)
  pasteNote.value = { error: '', waiting: null, text: [`${count} server${count > 1 ? 's' : ''} read. Check ${count > 1 ? 'them' : 'it'} below. Nothing is saved yet, and the pasted text was not stored.`,
    found.ignored.length ? `Not used: ${found.ignored.slice(0, 8).join(', ')}${found.ignored.length > 8 ? ' …' : ''}.` : '', ...renamed.slice(0, 5)].filter(Boolean).join(' ') }
  await nextTick()
  card.value?.querySelector('[data-mcp-name]')?.focus()
}
function summary(one) {
  const config = configOf(one)
  return config?.command || config?.url || ''
}
// The button that closed the form is gone with it, so the keyboard goes on where the form was opened.
async function close() {
  formOpen.value = false
  await nextTick()
  addButton.value?.focus()
}
async function keepEntered() {
  pasteNote.value = { error: '', text: '', waiting: null }
  await nextTick()
  card.value?.querySelector('[data-mcp-paste]')?.focus()
}
const openItems = one => toFillIn(configOf(one)).length
// Only an entry of one's own has its configuration here.
function savedOpenItems(item) {
  if (item.kind === 'api' || !item.configJson) return 0
  try { return toFillIn(JSON.parse(item.configJson)).length } catch { return 0 }
}

function parseApiConfig(configJson) {
  try {
    const obj = JSON.parse(configJson || '{}')
    return {
      specUrl: obj.specUrl || '',
      specType: obj.specType || 'auto',
      baseUrl: obj.baseUrl || ''
    }
  } catch {
    return { specUrl: '', specType: 'auto', baseUrl: '' }
  }
}

function openEdit(item) {
  editingId.value = item.id
  const api = item.kind === 'api'
  openWith([createDraft({ name: item.name, description: item.description || '', text: api ? '' : item.configJson || '' })], api)
  if (api) Object.assign(form.value, parseApiConfig(item.configJson))
}

function buildApiSecretJson(secret) {
  const trimmed = secret.trim()
  if (!trimmed) return null
  return trimmed.startsWith('{') ? trimmed : JSON.stringify({ token: trimmed })
}

async function toFirstError() {
  await nextTick()
  card.value?.querySelector('[aria-invalid="true"]')?.focus()
}
function apiPayload() {
  const name = draft.value.name.trim(), description = draft.value.description.trim()
  const { specUrl, specType, baseUrl, secret } = Object.fromEntries(Object.entries(form.value).map(([key, value]) => [key, value.trim()]))
  if (!isOrg.value && !editingId.value)
    return { name, description, specUrl, specType: specType || 'auto', save: true, ...(baseUrl ? { baseUrl } : {}), ...(secret ? { secret } : {}) }
  const secretJson = buildApiSecretJson(secret)
  return { name, description, kind: 'api', configJson: JSON.stringify({ specType: specType || 'auto', specUrl, ...(baseUrl ? { baseUrl } : {}) }),
    // Left out, an existing secret stays.
    ...(secretJson ? { secretJson } : {}) }
}
async function store(payload) {
  if (isOrg.value) return editingId.value ? api.updateAdminMcpServer(editingId.value, payload) : api.createAdminMcpServer(payload)
  if (editingId.value) return api.updateMcpServer(editingId.value, payload)
  return payload.kind ? api.createMcpServer(payload) : api.createMcpServerFromApi(payload)
}

async function save() {
  formError.value = ''
  if (isApi.value) {
    const name = draft.value.name.trim()
    draft.value.errors = name ? {} : { name: 'Name is required.' }
    if (!form.value.specUrl.trim()) formError.value = 'Spec URL is required for an API entry.'
    if (nameProblem.value || formError.value) return toFirstError()
  } else {
    const wrong = chosen.value.find(one => !validate(one))
    if (wrong) { at.value = drafts.value.indexOf(wrong); return toFirstError() }
    if (!chosen.value.length) { formError.value = 'Tick at least one server.'; return }
  }
  saving.value = true
  try {
    if (isApi.value) await store(apiPayload())
    // One after the other: what is saved leaves the list, so a second try does not save it twice.
    else for (const one of [...chosen.value]) {
      at.value = drafts.value.indexOf(one)
      await store({ name: one.name.trim(), description: one.description.trim(), kind: 'raw', configJson: textOf(one) })
      if (drafts.value.length > 1) { drafts.value.splice(at.value, 1); at.value = 0 }
      else break
    }
    await close()
    await load()
  } catch (e) {
    if (await savedButPending(e)) await close()
    else { formError.value = String(e.message || e); if (!editingId.value) await load() }
  }
  finally { saving.value = false }
}

// The change is stored and the hub goes on updating the routines, so the list has to show it; saving again would
// not help, and after a deletion there is nothing left to delete again.
async function savedButPending(e) {
  if (e.code !== 'routine_mcp_pending') return false
  await load()
  error.value = String(e.message || e)
  return true
}

function remove(item) {
  actionDialog.value.open({ title: `Delete MCP server “${item.name}”?`, message: MCP_CUT_OFF, action: 'Delete server', focusAfter: '[data-mcp-add], [data-mcp-name]', cancel: 'Keep', danger: true,
    run: async () => {
      error.value = ''
      try {
        if (isOrg.value) await api.deleteAdminMcpServer(item.id)
        else await api.deleteMcpServer(item.id)
        await load()
      } catch (e) { if (!await savedButPending(e)) throw e }
    } })
}

// Sharing expander: personal owners on own items; org catalog always (admin tab).
const shareOpenId = ref(null)
function canShare(item) {
  return isOrg.value || !!item.mine
}
function toggleShare(item) {
  shareOpenId.value = shareOpenId.value === item.id ? null : item.id
}

const title = computed(() => isOrg.value ? 'Org MCP catalog' : 'MCP servers')
const note = computed(() => isOrg.value
  ? 'Organization-wide MCP server entries. Without an enterprise license every signed-in user can use them; with a license, share each entry with everyone, specific users, or IdP groups.'
  : 'Reusable MCP server entries you can attach to any session. Paste what the instructions of a server give you, or fill in the form. Entries shared with you by other users are read-only.')
</script>

<template>
  <div class="embed">
    <ActionDialog ref="actionDialog" />
    <div class="embed-inner">
      <h3 class="pane-head">{{ title }}</h3>
      <p class="note">{{ note }}</p>

      <div v-if="!formOpen" class="row start">
        <button ref="addButton" class="primary" data-mcp-add @click="openCreate">Add MCP server</button>
      </div>
      <form v-else ref="card" class="card form-card" data-mcp-form novalidate @submit.prevent="save">
        <h4>{{ editingId ? 'Edit MCP server' : 'New MCP server' }}</h4>
        <div v-if="!editingId" class="field paste">
          <label for="mcp-paste">Paste a configuration <span class="dim">— from the server's instructions, or just its address</span></label>
          <textarea id="mcp-paste" v-model="pasted" rows="3" spellcheck="false" autocomplete="off" :maxlength="MAX_SNIPPET * 2" data-mcp-paste aria-describedby="mcp-paste-note"
            placeholder='{ "mcpServers": { … } }' @input="onPasted"></textarea>
          <div id="mcp-paste-note" aria-live="polite">
            <p v-if="pasteNote.error" class="err name-note" data-mcp-paste-error>{{ pasteNote.error }}</p>
            <p v-else-if="pasteNote.text" class="name-note read" data-mcp-paste-read>{{ pasteNote.text }}</p>
            <div v-else-if="pasteNote.waiting" class="replace" data-mcp-paste-waiting>
              <span>Replace what you entered below?</span>
              <button type="button" data-mcp-paste-replace @click="take(pasteNote.waiting)">Replace</button>
              <button type="button" data-mcp-paste-keep @click="keepEntered">Keep</button>
            </div>
            <p v-else class="note name-note">It is only read here. Nothing is started, and no address is opened.</p>
          </div>
          <button v-if="pasted.trim() && !pasteNote.waiting" type="button" data-mcp-paste-read-button @click="readPasted">Read it into the form</button>
        </div>
        <ul v-if="drafts.length > 1" class="found" aria-label="Servers to save" data-mcp-found>
          <li v-for="(one, index) in drafts" :key="index" :class="{ on: index === at }">
            <label class="tick"><input type="checkbox" v-model="one.include" :aria-label="`Save ${one.name || 'server without a name'}`" data-mcp-found-include /></label>
            <button type="button" :aria-current="index === at ? 'true' : null" data-mcp-found-open @click="at = index; formError = ''">
              <b>{{ one.name || 'No name yet' }}</b><span class="where">{{ summary(one) }}</span>
              <span v-if="openItems(one)" class="open">{{ openItems(one) }} to fill in</span></button>
          </li>
        </ul>
        <div :role="drafts.length > 1 ? 'group' : null" :aria-labelledby="drafts.length > 1 ? 'mcp-which' : null">
        <h5 v-if="drafts.length > 1" id="mcp-which" class="which" aria-live="polite" data-mcp-which>{{ draft.name || 'No name yet' }}, {{ at + 1 }} of {{ drafts.length }}</h5>
        <div v-if="!editingId || !isApi" class="tabs" role="group" aria-label="How the server is given">
          <button v-for="[kind, label] in [['address', 'Address'], ['command', 'Command'], ...(editingId || drafts.length > 1 ? [] : [['api', 'API']]), ['json', 'JSON']]" :key="kind" type="button"
            class="tab" :class="{ on: tab === kind }" :aria-pressed="tab === kind" :data-mcp-tab="kind" @click="choose(kind)">{{ label }}</button>
        </div>
        <p v-if="isApi && !editingId" class="note api-note">For an API that is no MCP server: AgentHub turns its OpenAPI or GraphQL description into tools.</p>
        <div class="field">
          <label for="mcp-server-name">Name <span class="dim">— letters, digits, “.”, “-” and “_”</span></label>
          <input id="mcp-server-name" v-model="draft.name" data-mcp-name placeholder="docs-search" autocomplete="off"
            :aria-invalid="!!nameProblem" aria-describedby="mcp-server-name-note" @input="delete draft.errors.name" />
          <div id="mcp-server-name-note" aria-live="polite">
            <p v-if="nameProblem" class="err name-note" data-mcp-name-problem>{{ nameProblem }}</p>
            <p v-else-if="nameTwin" class="note name-note" data-mcp-name-twin>Agents cannot tell this name from “{{ nameTwin }}”. A session with both gives one of them another name and shows it at the start.</p>
          </div>
        </div>
        <div class="field"><label for="mcp-server-description">Description <span class="dim">— optional</span></label><input id="mcp-server-description" v-model="draft.description" data-mcp-desc placeholder="What this server provides" /></div>

        <template v-if="isApi">
          <div class="field">
            <label for="mcp-spec-url">Spec URL</label>
            <input id="mcp-spec-url" v-model="form.specUrl" :aria-invalid="!!formError && !form.specUrl.trim()" data-mcp-spec-url placeholder="https://…/openapi.json" />
          </div>
          <div class="field">
            <label>Spec type</label>
            <select v-model="form.specType" data-mcp-spec-type>
              <option value="auto">auto</option>
              <option value="openapi">openapi</option>
              <option value="graphql">graphql</option>
            </select>
          </div>
          <div class="field">
            <label>Base URL <span class="dim">— optional override</span></label>
            <input v-model="form.baseUrl" data-mcp-base-url placeholder="https://api.example.com" />
          </div>
          <div class="field">
            <label>Secret <span class="dim">— optional bearer/token{{ editingId ? '; leave empty to keep' : '' }}</span></label>
            <input v-model="form.secret" data-mcp-secret type="password" autocomplete="off" placeholder="token or JSON object" />
          </div>
        </template>
        <McpEntryForm v-else :key="draft.id" :draft="draft" :stored="stored" />

        <p v-if="!isApi && draft.view === 'json' && hasLiteralMcpValues(draft.json)" class="literal-warning" role="note" data-mcp-literal-warning>{{ literalWarning }}</p>
        </div>
        <p v-if="formError" class="err" role="alert" data-mcp-form-error>{{ formError }}</p>
        <div class="row">
          <button type="button" @click="close">Cancel</button>
          <button type="submit" class="primary" data-mcp-save :disabled="saving">{{ saving ? 'Saving…' : drafts.length > 1 ? `Save ${chosen.length} servers` : 'Save' }}</button>
        </div>
      </form>

      <p v-if="error" class="err">{{ error }}</p>
      <p v-if="loading" class="muted">Loading…</p>
      <p v-else-if="!items.length" class="muted">No MCP servers yet — add one to reuse it across sessions.</p>
      <div v-else class="list">
        <div v-for="item in items" :key="item.id" class="card item" data-mcp-row>
          <div class="item-row">
            <div class="item-info">
              <div>
                <span class="item-name">{{ item.name }}</span>
                <span class="pill kind" data-mcp-kind>{{ item.kind || 'raw' }}</span>
                <span v-if="savedOpenItems(item)" class="pill open" data-mcp-row-open>{{ savedOpenItems(item) }} to fill in</span>
                <span v-if="item.hasSecret" class="pill secret" data-mcp-has-secret>has secret</span>
                <span v-if="!isOrg && !item.mine" class="pill shared" data-mcp-shared>shared · {{ item.owner }}</span>
              </div>
              <p v-if="item.needsReentry" class="err" data-mcp-needs-reentry>Secret unavailable. Edit this server and re-enter its secret, or ask an administrator to restore the original keys.</p>
              <div v-if="item.description" class="item-desc">{{ item.description }}</div>
            </div>
            <div v-if="isOrg || item.mine" class="item-actions">
              <button v-if="canShare(item)" data-mcp-share-toggle @click="toggleShare(item)">Sharing {{ shareOpenId === item.id ? '▾' : '▸' }}</button>
              <button data-mcp-edit @click="openEdit(item)">Edit</button>
              <button class="danger" data-mcp-delete @click="remove(item)">Delete</button>
            </div>
          </div>
          <div v-if="canShare(item) && shareOpenId === item.id" data-mcp-share-controls>
            <p v-if="item.kind !== 'api' && hasLiteralMcpValues(item.configJson)" class="literal-warning" role="note" data-mcp-literal-warning>{{ literalWarning }}</p>
            <LibraryShareControls kind="mcp-servers" :item-id="item.id" />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.literal-warning { padding: 12px; border: 1px solid var(--border); border-radius: 8px; color: var(--strong); background: var(--panel-2); font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.pane-head { font-size: 22px; margin: 0 0 16px; }
.note { color: var(--muted); font-size: 12px; line-height: 1.5; margin: 0 0 16px; }
.name-note { margin: 6px 0 0; }
.row { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
.row.start { justify-content: flex-start; margin-bottom: 16px; }
.form-card { padding: 18px 20px; margin-bottom: 16px; }
.form-card h4 { margin: 0 0 12px; font-size: 15px; }
.tabs { display: flex; gap: 6px; margin-bottom: 14px; }
.tabs .tab { padding: 6px 10px; border-radius: 8px; font-size: 12px; border: 1px solid var(--border); background: none; color: var(--muted); }
.tabs .tab.on { background: var(--panel-2); color: var(--strong); font-weight: 600; border-color: transparent; }
.paste { padding-bottom: 14px; border-bottom: 1px solid var(--border); }
.paste > button { margin-top: 8px; font-size: 12px; }
.read { color: var(--ok); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.replace { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; font-size: 13px; }
.api-note { margin-bottom: 14px; }
.found { display: flex; flex-direction: column; gap: 4px; margin: 0 0 14px; padding: 0; list-style: none; }
.which { margin: 0 0 10px; font-size: 14px; overflow-wrap: anywhere; }
.pill.open { color: var(--warn); }
.tick { display: flex; flex: none; align-items: center; justify-content: center; min-width: 36px; min-height: 36px; margin: 0; cursor: pointer; }
.found li { display: flex; align-items: center; gap: 2px; padding: 0 10px 0 0; border: 1px solid var(--border); border-radius: 10px; }
.found li.on { border-color: var(--accent); background: var(--panel-2); }
.found input { flex: none; width: auto; }
.found button { display: flex; flex: 1; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; min-width: 0; padding: 9px 0; border: 0; background: none; text-align: left; font-weight: 400; }
.found .where { flex: 1 1 120px; min-width: 0; overflow: hidden; color: var(--muted); font-family: var(--mono); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.found .open { color: var(--warn); font-size: 12px; }
.dim { color: var(--faint); font-weight: 400; }
.list { display: flex; flex-direction: column; gap: 10px; }
.item { padding: 14px 16px; }
.item-row { display: flex; align-items: center; gap: 12px; }
.item-info { flex: 1; min-width: 0; }
.item-name { font-weight: 600; color: var(--strong); }
.item-desc { color: var(--muted); font-size: 12px; margin-top: 3px; }
.item-actions { display: flex; gap: 8px; flex-shrink: 0; }
.pill { border: 1px solid var(--border-3); color: var(--muted); font-family: var(--mono); font-weight: 400; margin-left: 8px; font-size: 11px; padding: 1px 6px; border-radius: 999px; }
.pill.kind { text-transform: lowercase; }
.pill.secret { color: var(--muted-2); }
.pill.shared { }
.muted { color: var(--muted); font-size: 12px; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
@media (max-width: 620px) { .item-row { flex-wrap: wrap; } }
@media (pointer: coarse) { .tick { min-width: 44px; min-height: 44px; } .form-card button, .form-card .field > input, .form-card .field > select, .item-actions button { min-height: 44px; } }
</style>
