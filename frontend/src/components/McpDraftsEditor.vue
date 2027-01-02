<script setup>
// The servers being entered: paste box, list and fields (#1001, docs/mcp-entry-form.md). Settings, a project and a
// session use it; what happens to the drafts is up to each of them.
import McpEntryForm from './McpEntryForm.vue'
import { computed, nextTick, ref, useId } from 'vue'
import { hasLiteralMcpValues, LITERAL_WARNING } from '../lib/mcp-literals.js'
import { mcpNameProblem, sameNameInSession } from '../lib/mcp-names.js'
import { configOf, createDraft, showForm, showJson, unchanged, untouched, validate } from '../lib/mcp-draft.js'
import { MAX_SNIPPET, readSnippet, toFillIn } from '../lib/mcp-entry.js'

const props = defineProps({
  // A saved server is changed: no paste, and its kind stays.
  editing: { type: Boolean, default: false },
  /** Other servers a session could have as well, for the warning about names. */
  others: { type: Array, default: () => [] },
  ownId: { type: String, default: null },
  /** Where the values end up and who can read them. */
  stored: { type: String, required: true },
  api: { type: Boolean, default: false },
  describe: { type: Boolean, default: false },
  // The list is what there is, not what to save: rows are removed instead of unticked.
  removable: { type: Boolean, default: false }
})
const drafts = defineModel('drafts', { type: Array, required: true })
const isApi = defineModel('isApi', { type: Boolean, default: false })
const at = defineModel('at', { type: Number, default: 0 })
const uid = useId()
const root = ref(null)
const draft = computed(() => drafts.value[at.value])
const pasted = ref('')
const pasteNote = ref({ error: '', text: '', waiting: null })
const nameProblem = computed(() => mcpNameProblem(draft.value.name, draft.value.savedName) || draft.value.errors.name || '')
const nameTwin = computed(() => nameProblem.value ? null : sameNameInSession(draft.value.name,
  [...props.others, ...drafts.value.filter((_, index) => index !== at.value)], props.ownId))
const tab = computed(() => isApi.value ? 'api' : draft.value.view === 'json' ? 'json' : draft.value.form.via)

function choose(kind) {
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
  if (props.removable || drafts.value.length === 1 && untouched(draft.value) && !isApi.value) take(found)
  else pasteNote.value.waiting = found
}
async function take(found) {
  const read = found.servers.map(server => createDraft({ name: server.name, config: server.config }))
  // A session has its servers already, so a paste adds to them.
  const kept = props.removable ? drafts.value.filter(one => !untouched(one)) : []
  drafts.value = [...kept, ...read]
  at.value = kept.length
  isApi.value = false
  pasted.value = ''
  const count = found.servers.length
  const renamed = found.servers.filter(server => server.givenName && server.givenName !== server.name).map(server => `“${server.givenName}” is now “${server.name}”.`)
  pasteNote.value = { error: '', waiting: null, text: [`${count} server${count > 1 ? 's' : ''} read. Check ${count > 1 ? 'them' : 'it'} below. Nothing is saved yet, and the pasted text was not stored.`,
    found.ignored.length ? `Not used: ${found.ignored.slice(0, 8).join(', ')}${found.ignored.length > 8 ? ' …' : ''}.` : '', ...renamed.slice(0, 5)].filter(Boolean).join(' ') }
  await nextTick()
  root.value?.querySelector('[data-mcp-name]')?.focus()
}
async function keepEntered() {
  pasteNote.value = { error: '', text: '', waiting: null }
  await nextTick()
  root.value?.querySelector('[data-mcp-paste]')?.focus()
}
async function remove(index) {
  const left = drafts.value.filter((_, other) => other !== index)
  drafts.value = left.length ? left : [createDraft()]
  at.value = Math.max(0, Math.min(at.value > index ? at.value - 1 : at.value, left.length - 1))
  await nextTick()
  root.value?.querySelector('[data-mcp-paste]')?.focus()
}
function summary(one) {
  const config = configOf(one)
  return config?.command || config?.url || ''
}
const openItems = one => toFillIn(configOf(one)).length

async function toFirstError() {
  await nextTick()
  root.value?.querySelector('[aria-invalid="true"]')?.focus()
}
// A session keeps its servers under their names, so the second one would replace the first. The one to rename
// is never a stored one that nobody touched.
function sameName(one) {
  const own = drafts.value.indexOf(one)
  if (!drafts.value.some((other, index) => other !== one && (index < own || unchanged(other)) && !untouched(other) && other.name.trim() === one.name.trim())) return false
  one.errors = { ...one.errors, name: 'Another server of this session has this name.' }
  return true
}
/** Whether these servers can be used as they are. If not, the first mistake is shown and has the focus. */
function check(list) {
  const wrong = list.find(one => unchanged(one) ? (one.errors = {}, false) : !validate(one) || props.removable && sameName(one))
  if (!wrong) return true
  at.value = drafts.value.indexOf(wrong)
  toFirstError()
  return false
}
const focusName = async () => { await nextTick(); root.value?.querySelector('[data-mcp-name]')?.focus() }
defineExpose({ check, toFirstError, focusName })
</script>

<template>
  <div ref="root" data-mcp-editor>
    <div v-if="!editing" class="field paste">
      <label :for="`mcp-paste-${uid}`">Paste a configuration <span class="dim">— from the server's instructions, or just its address</span></label>
      <textarea :id="`mcp-paste-${uid}`" v-model="pasted" rows="3" spellcheck="false" autocomplete="off" :maxlength="MAX_SNIPPET * 2" data-mcp-paste :aria-describedby="`mcp-paste-note-${uid}`"
        placeholder='{ "mcpServers": { … } }' @input="onPasted"></textarea>
      <div :id="`mcp-paste-note-${uid}`" aria-live="polite">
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
    <ul v-if="drafts.length > 1 || removable" class="found" :aria-label="removable ? 'Servers of this session only' : 'Servers to save'" data-mcp-found>
      <li v-for="(one, index) in drafts" :key="index" :class="{ on: index === at }">
        <label v-if="!removable" class="tick"><input type="checkbox" v-model="one.include" :aria-label="`Save ${one.name || 'server without a name'}`" data-mcp-found-include /></label>
        <button type="button" :aria-current="index === at ? 'true' : null" data-mcp-found-open @click="at = index">
          <b>{{ one.name || 'No name yet' }}</b><span class="where">{{ summary(one) }}</span>
          <span v-if="openItems(one)" class="open">{{ openItems(one) }} to fill in</span></button>
        <button v-if="removable" type="button" class="remove" :aria-label="`Remove ${one.name || 'server without a name'}`" title="Remove" data-mcp-remove @click="remove(index)">✕</button>
      </li>
    </ul>
    <div :role="drafts.length > 1 ? 'group' : null" :aria-labelledby="drafts.length > 1 ? `mcp-which-${uid}` : null">
    <h5 v-if="drafts.length > 1" :id="`mcp-which-${uid}`" class="which" aria-live="polite" data-mcp-which>{{ draft.name || 'No name yet' }}, {{ at + 1 }} of {{ drafts.length }}</h5>
    <div v-if="!editing || !isApi" class="tabs" role="group" aria-label="How the server is given">
      <button v-for="[kind, label] in [['address', 'Address'], ['command', 'Command'], ...(!api || editing || drafts.length > 1 ? [] : [['api', 'API']]), ['json', 'JSON']]" :key="kind" type="button"
        class="tab" :class="{ on: tab === kind }" :aria-pressed="tab === kind" :data-mcp-tab="kind" @click="choose(kind)">{{ label }}</button>
    </div>
    <p v-if="isApi && !editing" class="note api-note">For an API that is no MCP server: AgentHub turns its OpenAPI or GraphQL description into tools.</p>
    <div class="field">
      <label :for="`mcp-server-name-${uid}`">Name <span class="dim">— letters, digits, “.”, “-” and “_”</span></label>
      <input :id="`mcp-server-name-${uid}`" v-model="draft.name" data-mcp-name placeholder="docs-search" autocomplete="off"
        :aria-invalid="!!nameProblem" :aria-describedby="`mcp-server-name-note-${uid}`" @input="delete draft.errors.name" />
      <div :id="`mcp-server-name-note-${uid}`" aria-live="polite">
        <p v-if="nameProblem" class="err name-note" data-mcp-name-problem>{{ nameProblem }}</p>
        <p v-else-if="nameTwin" class="note name-note" data-mcp-name-twin>Agents cannot tell this name from “{{ nameTwin }}”. A session with both gives one of them another name and shows it at the start.</p>
      </div>
    </div>
    <div v-if="describe" class="field"><label :for="`mcp-server-description-${uid}`">Description <span class="dim">— optional</span></label><input :id="`mcp-server-description-${uid}`" v-model="draft.description" data-mcp-desc placeholder="What this server provides" /></div>

    <slot v-if="isApi" name="api" />
    <McpEntryForm v-else :key="draft.id" :draft="draft" :stored="stored" />

    <p v-if="!isApi && draft.view === 'json' && hasLiteralMcpValues(draft.json)" class="literal-warning" role="note" data-mcp-literal-warning>{{ LITERAL_WARNING }}</p>
    </div>
  </div>
</template>

<style scoped>
.literal-warning { padding: 12px; border: 1px solid var(--border); border-radius: 8px; color: var(--strong); background: var(--panel-2); font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.note { color: var(--muted); font-size: 12px; line-height: 1.5; margin: 0 0 16px; }
.name-note { margin: 6px 0 0; }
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
.tick { display: flex; flex: none; align-items: center; justify-content: center; min-width: 36px; min-height: 36px; margin: 0; cursor: pointer; }
.found li { display: flex; align-items: center; gap: 2px; padding: 0 10px 0 0; border: 1px solid var(--border); border-radius: 10px; }
.found li.on { border-color: var(--accent); background: var(--panel-2); }
.found input { flex: none; width: auto; }
.found button { display: flex; flex: 1; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; min-width: 0; padding: 9px 0; border: 0; background: none; text-align: left; font-weight: 400; }
.found .where { flex: 1 1 120px; min-width: 0; overflow: hidden; color: var(--muted); font-family: var(--mono); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.found .open { color: var(--warn); font-size: 12px; }
.dim { color: var(--faint); font-weight: 400; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
.found li > button:first-child { padding-left: 12px; }
.found .remove { flex: none; justify-content: center; min-width: 36px; color: var(--muted); }
@media (pointer: coarse) { .tick, .found .remove { min-width: 44px; min-height: 44px; } button, .field > input { min-height: 44px; } }
</style>
