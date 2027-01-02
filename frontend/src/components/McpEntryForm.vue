<script setup>
// The fields of one MCP server entry (#1001). The draft and its rules are in lib/mcp-draft.js; this shows
// them, says what is still open and what would keep a session from starting.
import { computed, nextTick, ref } from 'vue'
import { configOf, secretName } from '../lib/mcp-draft.js'
import { STRICT_AGENTS, asksForInput, hasVariable, leftOutBecause, otherFields, placeholders, referenceIn, toFillIn } from '../lib/mcp-entry.js'

const props = defineProps({ draft: { type: Object, required: true }, stored: { type: String, default: '' } })
const root = ref(null)
const shown = ref(false)
const replaced = ref(null)
const uid = Math.random().toString(36).slice(2, 8)

const form = computed(() => props.draft.form)
const list = computed(() => form.value.via === 'address' ? 'headers' : 'env')
const word = computed(() => form.value.via === 'address' ? { one: 'header', title: 'Headers', name: 'Name of the header', add: 'Add header', example: 'Authorization' }
  : { one: 'variable', title: 'Variables', name: 'Name of the variable', add: 'Add variable', example: 'API_KEY' })
const config = computed(() => configOf(props.draft))
const others = computed(() => props.draft.view === 'form' ? otherFields(config.value) : [])
const problems = computed(() => config.value && (config.value.url || config.value.command) ? leftOutBecause(config.value) : [])
const approves = computed(() => ['autoApprove', 'alwaysAllow'].filter(key => config.value && key in config.value))
const has = id => problems.value.some(problem => problem.id === id)
const references = computed(() => form.value.via === 'address' && props.draft.view === 'form' ? [...new Set(form.value.headers.map(row => referenceIn(row.value)).filter(Boolean))] : [])
const toFill = computed(() => config.value ? toFillIn(config.value) : [])
// Proven with the real Claude Code, Codex and OpenCode, for headers only.
const typedToken = computed(() => form.value.via === 'address' && form.value.headers.some(row => row.value && !referenceIn(row.value)))
const error = key => props.draft.errors[key]

async function add() {
  form.value[list.value].push({ name: '', value: '' })
  await nextTick()
  root.value?.querySelector(`[data-row="${list.value}.${form.value[list.value].length - 1}"] input`)?.focus()
}
async function removeRow(index) {
  form.value[list.value].splice(index, 1)
  await nextTick()
  // The button that was pressed is gone; the next row or "Add" takes the focus.
  root.value?.querySelector(`[data-row="${list.value}.${Math.min(index, form.value[list.value].length - 1)}"] input, [data-mcp-add-row]`)?.focus()
}
// Each of these buttons goes away with its own click.
async function focusField(selector) {
  await nextTick()
  root.value?.querySelector(selector)?.focus()
}
function goTo(where) {
  if (props.draft.view === 'json') return focusField('[data-mcp-config]')
  const index = form.value[list.value].findIndex(row => row.name.trim() === where)
  focusField(where === 'Address' ? '[data-mcp-url]' : where === 'Command' ? '[data-mcp-command]' : where.startsWith('Argument ') ? '[data-mcp-args]' : `[data-row="${list.value}.${index}"] [data-mcp-value]`)
}
function dropOthers() {
  const known = new Set(['enabled', 'enabledTools', 'disabledTools', 'envHeaders', 'bearerTokenEnvVar', 'disabled', 'autoApprove', 'alwaysAllow'])
  for (const key of others.value) if (!known.has(key)) delete props.draft.base[key]
  focusField('[data-mcp-url], [data-mcp-command]')
}
// The token typed so far is worth keeping: the person needs it for the secret, or changes their mind.
function takeFromSecret() {
  const row = form.value.headers.find(item => item.name.trim().toLowerCase() === 'authorization')
  if (!row) return
  replaced.value = { row, value: row.value }
  row.value = `Bearer \${${secretName(props.draft.name)}}`
  focusField('[data-mcp-secret-undo]')
}
function undo() {
  const index = form.value.headers.indexOf(replaced.value.row)
  replaced.value.row.value = replaced.value.value
  replaced.value = null
  focusField(`[data-row="headers.${index}"] [data-mcp-value]`)
}
</script>

<template>
  <div ref="root" data-mcp-entry>
    <template v-if="draft.view === 'form'">
      <div v-if="form.via === 'address'" class="field">
        <label :for="`mcp-url-${uid}`">Address</label>
        <input :id="`mcp-url-${uid}`" v-model="form.url" class="mono" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://mcp.example.com/mcp"
          data-mcp-url :aria-invalid="!!error('url')" :aria-describedby="error('url') ? `mcp-url-error-${uid}` : null" />
        <p v-if="error('url')" :id="`mcp-url-error-${uid}`" class="wrong" data-mcp-error="url">{{ error('url') }}</p>
        <p v-if="hasVariable(form.url)" class="help" data-mcp-url-variable>The address is passed on as written. Whether ${…} in it is replaced by a variable of the session depends on the agent.</p>
      </div>
      <template v-else>
        <div class="field">
          <label :for="`mcp-command-${uid}`">Command</label>
          <input :id="`mcp-command-${uid}`" v-model="form.command" class="mono" autocomplete="off" spellcheck="false" placeholder="npx"
            data-mcp-command :aria-invalid="!!error('command')" :aria-describedby="`mcp-command-help-${uid}`" />
          <p v-if="error('command')" class="wrong" data-mcp-error="command">{{ error('command') }}</p>
          <p :id="`mcp-command-help-${uid}`" class="help">It runs inside the session, so the program has to be in the session's image. Node.js with npx, and Python, are.</p>
        </div>
        <div class="field">
          <label :for="`mcp-args-${uid}`">Arguments <span class="dim">— one per line</span></label>
          <textarea :id="`mcp-args-${uid}`" v-model="form.args" rows="3" spellcheck="false" placeholder="-y&#10;@example/server" data-mcp-args></textarea>
        </div>
      </template>
      <fieldset class="field rows" :data-mcp-rows="list">
        <legend>{{ word.title }} <span class="dim">— optional</span></legend>
        <div v-for="(row, index) in form[list]" :key="index" class="pair" :data-row="`${list}.${index}`">
          <input v-model="row.name" class="mono" autocomplete="off" spellcheck="false" :aria-label="`${word.name} ${index + 1}`" :placeholder="word.example"
            :aria-invalid="!!error(`${list}.${index}`)" />
          <!-- A reference or an example is no secret; hidden, nobody saw that it still had to be replaced. -->
          <input v-model="row.value" class="mono" autocomplete="off" spellcheck="false" :type="shown || !row.value || placeholders({ url: row.value }).length ? 'text' : 'password'"
            :aria-label="`Value of ${row.name.trim() || `${word.one} ${index + 1}`}`" placeholder="value" data-mcp-value />
          <button type="button" class="ghost" :aria-label="`Remove ${row.name.trim() || `${word.one} ${index + 1}`}`" title="Remove" @click="removeRow(index)">✕</button>
          <p v-if="error(`${list}.${index}`)" class="wrong" :data-mcp-error="`${list}.${index}`">{{ error(`${list}.${index}`) }}</p>
        </div>
        <div class="row-actions">
          <button type="button" data-mcp-add-row @click="add">{{ word.add }}</button>
          <button v-if="form[list].some(row => row.value)" type="button" class="ghost" data-mcp-show-values :aria-pressed="shown" @click="shown = !shown">{{ shown ? 'Hide values' : 'Show values' }}</button>
        </div>
        <p v-if="form[list].length" class="help" data-mcp-stored>{{ stored }}</p>
        <p v-if="typedToken" class="help" data-mcp-better>Better for a token: write <code>{{ '${NAME}' }}</code> here, or <code>{{ 'Bearer ${NAME}' }}</code> in Authorization, and give the session a secret that is delivered as the variable NAME.</p>
      </fieldset>
      <p v-if="others.length" class="help" data-mcp-others>Also in this entry and kept as they are: {{ others.join(', ') }}. You can see and change them under JSON.</p>
    </template>
    <div v-else class="field">
      <label :for="`mcp-json-${uid}`">Config <span class="dim">— one server entry (JSON object), not a full .mcp.json</span></label>
      <textarea :id="`mcp-json-${uid}`" v-model="draft.json" data-mcp-config rows="9" spellcheck="false" placeholder='{ "type": "http", "url": "https://mcp.example.com/mcp" }' :aria-invalid="!!error('config')"></textarea>
      <p v-if="error('config')" class="wrong" role="alert" data-mcp-form-error>{{ error('config') }}</p>
    </div>

    <div v-if="toFill.length || references.length" class="note" role="note" data-mcp-to-fill>
      <template v-if="toFill.length"><strong>Still to fill in</strong>
        <ul><li v-for="(item, index) in toFill" :key="index"><button type="button" class="go" data-mcp-go @click="goTo(item.where)">{{ item.where }}: <code>{{ item.text }}</code></button></li></ul></template>
      <p v-for="name in references" :key="name"><code>{{ '${' + name + '}' }}</code> is taken from the session's variable of that name: create a secret called <code>{{ name }}</code>
        under Settings → Secrets, delivered as a variable, and select it for the session. Or type the value instead.</p>
      <button v-if="replaced" type="button" data-mcp-secret-undo @click="undo">Put the typed value back</button>
    </div>
    <p v-if="config && asksForInput(config, draft.name)" class="note warn" role="note" data-mcp-asks>No agent gets this server as it is: it takes a value from “inputs”, which an editor would ask you for. Enter the value itself.</p>
    <div v-if="problems.length" class="note warn" role="note" data-mcp-left-out>
      <strong>Sessions with {{ STRICT_AGENTS }} start without this server</strong>
      <ul><li v-for="(problem, index) in problems" :key="index">{{ problem.text }}</li></ul>
      <div v-if="draft.view === 'form' && (has('fields') || has('authorization'))" class="row-actions">
        <button v-if="has('fields')" type="button" data-mcp-drop-fields @click="dropOthers">Leave the unknown fields out</button>
        <button v-if="has('authorization')" type="button" data-mcp-use-secret @click="takeFromSecret">Take the token from a secret</button>
      </div>
    </div>
    <p v-if="approves.length" class="help" data-mcp-approves>{{ approves.join(' and ') }} approves nothing here. The approval settings of the session apply.</p>
    <p v-if="config?.disabled === true" class="help" data-mcp-disabled>This entry is switched off ("disabled": true), so sessions start without it.</p>
  </div>
</template>

<style scoped>
.mono { font-family: var(--mono); font-size: 13px; }
.dim { color: var(--faint); font-weight: 400; }
.help { margin: 6px 0 0; color: var(--muted); font-size: 12px; line-height: 1.5; }
.wrong { margin: 6px 0 0; color: var(--danger); font-size: 12px; line-height: 1.5; }
[aria-invalid="true"] { border-color: var(--danger); }
.rows { min-width: 0; margin-inline: 0; padding: 0; border: 0; }
.rows legend { padding: 0; margin-bottom: 6px; color: var(--muted-2); font-size: 12px; }
.pair { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) auto; gap: 8px; margin-bottom: 8px; }
.pair .wrong { grid-column: 1 / -1; margin: 0; }
.row-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.row-actions button { font-size: 12px; }
.note { margin: 0 0 14px; padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; background: var(--panel-2); color: var(--text); font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.help + .note { margin-top: 12px; }
.note.warn { border-color: var(--warn); }
.go { padding: 2px 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; text-decoration: underline; text-underline-offset: 3px; }
.help code { font-family: var(--mono); }
.note ul { margin: 4px 0 8px; padding-left: 18px; }
.note p { margin: 4px 0 8px; }
.note > :last-child { margin-bottom: 0; }
.note code { font-family: var(--mono); font-size: 12px; }
@media (max-width: 520px) {
  .pair { grid-template-columns: minmax(0, 1fr) auto; }
  .pair input:first-child { grid-column: 1 / -1; }
}
@media (pointer: coarse) { input, button { min-height: 44px; } .pair button { min-width: 44px; } }
</style>
