<script setup>
// The MCP servers of one session, the same block when a session is created and when it is edited (#857).
import { computed, nextTick, ref, watch } from 'vue'
import McpDraftsEditor from './McpDraftsEditor.vue'
import { createDraft, untouched } from '../lib/mcp-draft.js'
import { besideServers, readDocument, writeDocument } from '../lib/mcp-session.js'
import { mcpBadgeLabel } from '../lib/agent.js'
import { mcpProblemLabel } from '../lib/project-mcp.js'

const props = defineProps({
  servers: { type: Array, default: () => [] },
  // The project the session is in: its servers are shown here, and changed in the project's settings.
  project: { type: Object, default: null },
  // A routine's own servers are fixed once it is created.
  projectOnly: { type: Boolean, default: false }
})
const selected = defineModel('selected', { type: Array, default: () => [] })
const url = defineModel('url', { type: String, default: '' })
const name = defineModel('name', { type: String, default: '' })
const saveToLibrary = defineModel('saveToLibrary', { type: Boolean, default: false })
const json = defineModel('json', { type: String, default: '' })

// Saved with the session as one text. It is the form's as long as the form can hold it, else it stays a text.
const STORED = 'Stored as written with this session. Its agent can read the values, and so can the agents of sessions it starts. People you share the session with do not see them here, but can get them from the agent.'
const drafts = ref([])
const at = ref(0)
const asText = ref(false)
const editor = ref(null)
const section = ref(null)
let original = ''
let written = null
function load(text) {
  const read = readDocument(text)
  original = text
  asText.value = read === null
  drafts.value = read || []
  at.value = 0
}
watch(json, text => { if (text !== written) load(text) }, { immediate: true })
watch(drafts, () => { if (!asText.value) json.value = written = writeDocument(drafts.value, original) }, { deep: true })
const beside = computed(() => besideServers(json.value))
const filled = () => drafts.value.filter(one => !untouched(one))

const focusOn = async selector => { await nextTick(); section.value?.querySelector(selector)?.focus() }
function add() {
  // Another empty one would only be in the way of the first.
  const empty = drafts.value.findIndex(untouched)
  if (empty >= 0) { at.value = empty; return focusOn('[data-mcp-name]') }
  const first = !drafts.value.length
  drafts.value = [...drafts.value, createDraft()]
  at.value = drafts.value.length - 1
  focusOn(first ? '[data-mcp-paste]' : '[data-mcp-name]')
}
function toText() {
  if (!check()) return
  written = json.value
  asText.value = true
  focusOn('[data-mcp-config]')
}
const textProblem = ref('')
function toForm() {
  textProblem.value = ''
  load(json.value)
  if (asText.value) { textProblem.value = 'The form cannot show this. It needs valid JSON with an "mcpServers" object.'; return focusOn('[data-mcp-config]') }
  focusOn('[data-mcp-name], [data-mcp-add-own]')
}
/** Whether the form can be saved; if not, the first mistake has the focus. */
function check() {
  if (props.projectOnly || asText.value || !drafts.value.length) return true
  return editor.value.check(filled())
}
defineExpose({ check })

const ownNames = computed(() => {
  const names = props.servers.filter(s => selected.value.includes(s.id)).map(s => s.name)
  if (url.value.trim() && name.value.trim()) names.push(name.value.trim())
  try { names.push(...Object.keys(JSON.parse(json.value || '{}').mcpServers || {})) } catch { /* Being typed; the form says so on save. */ }
  return names
})
</script>
<template>
  <section ref="section" class="mcp" aria-labelledby="mcp-section" data-mcp-section>
    <h2 id="mcp-section">MCP servers</h2>
    <p class="lead">Tools and data the agent can use besides its own.</p>
    <div v-if="project?.mcpServers?.length" class="field" data-project-mcp-servers>
      <p class="from">From the project “{{ project.name }}” <span class="dim">— change them in the project settings</span></p>
      <ul>
        <li v-for="s in project.mcpServers" :key="s.id" :data-from-project="s.id">{{ s.name }}
          <span v-if="s.problem" class="problem">⚠ Not added: {{ mcpProblemLabel(s.problem) }}</span>
          <span v-else-if="ownNames.includes(s.name)" class="dim">— this session’s own “{{ s.name }}” is used instead</span></li>
      </ul>
    </div>
    <template v-if="!projectOnly">
    <div v-if="servers.length" class="field" data-mcp-picker>
      <label>Saved MCP servers <span class="dim">— from your library</span></label>
      <label v-for="s in servers" :key="s.id" class="check">
        <input type="checkbox" :value="s.id" v-model="selected" data-mcp-option />
        <span>{{ s.name }} <span class="mcp-badge" :data-mcp-badge="s.id">{{ mcpBadgeLabel(s) }}</span></span>
      </label>
    </div>
    <div class="field" data-ephemeral-api>
      <label for="mcp-api-url">API URL <span class="dim">— OpenAPI/GraphQL for this session</span></label>
      <input id="mcp-api-url" v-model="url" data-ephemeral-url class="mono" placeholder="https://…/openapi.json" />
      <div class="ephemeral-row">
        <input v-model="name" data-ephemeral-name aria-label="Name of the API" placeholder="name" />
        <label class="check"><input type="checkbox" v-model="saveToLibrary" data-ephemeral-save /><span>Save to my library</span></label>
      </div>
    </div>
    <div class="field own" data-mcp-own>
      <p class="from">For this session only</p>
      <template v-if="asText">
        <label for="mcp-json">Configuration <span class="dim">— a whole .mcp.json, empty = none</span></label>
        <textarea id="mcp-json" data-mcp-config v-model="json" class="mono" rows="9" spellcheck="false" :aria-invalid="!!textProblem" placeholder='{ "mcpServers": { "docs": { "url": "https://mcp.example.com/mcp" } } }'></textarea>
        <p v-if="textProblem" class="problem" role="alert" data-mcp-text-problem>{{ textProblem }}</p>
        <button type="button" data-mcp-as-form @click="toForm">Show as a form</button>
      </template>
      <template v-else>
        <McpDraftsEditor v-if="drafts.length" ref="editor" v-model:drafts="drafts" v-model:at="at" :others="servers.filter(s => selected.includes(s.id))" :stored="STORED" removable />
        <p v-if="beside.length" class="hint" data-mcp-beside>Stored, but not used by the session: {{ beside.join(', ') }}. Only the servers are.</p>
        <div class="own-actions">
          <button type="button" data-mcp-add-own @click="add">{{ drafts.length ? 'Add another server' : 'Add an MCP server' }}</button>
          <button type="button" class="ghost" data-mcp-as-text @click="toText">Edit all as JSON</button>
        </div>
      </template>
    </div>
    </template>
  </section>
</template>

<style scoped>
.mcp { margin: 30px 0 20px; padding-top: 14px; border-top: 1px solid var(--border); }
.mcp h2 { margin: 0; color: var(--strong); font: 600 22px/1.4 var(--ui); letter-spacing: 0; }
.lead { margin: 4px 0 18px; color: var(--muted); }
.from { margin: 0 0 6px; color: var(--strong); font-size: 13px; font-weight: 600; }
.mcp ul { margin: 0; padding-left: 20px; color: var(--text); font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; }
.problem { display: block; font-size: 12px; }
.own { padding-top: 6px; }
.own-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.hint { margin: 0 0 12px; color: var(--muted); font-size: 12px; line-height: 1.5; }
.dim { color: var(--faint); font-weight: 400; }
.mono { font-family: var(--mono); font-size: 13px; }
.check { display: flex; align-items: center; gap: 10px; min-height: 24px; margin: 0 0 6px; font-size: 13px; color: var(--text); cursor: pointer; }
.check input { width: auto; }
.mcp-badge { display: inline-block; margin-left: 6px; padding: 1px 6px; border: 1px solid var(--border-2); border-radius: 4px; color: var(--muted-3); font-size: 11px; font-weight: 700; }
.ephemeral-row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 8px; }
.ephemeral-row .check { margin: 0; }
.ephemeral-row input[data-ephemeral-name] { width: 180px; max-width: 100%; }
@media (pointer: coarse), (max-width: 760px) { .check, .own button, input:not([type="checkbox"]) { min-height: 44px; } }
</style>
