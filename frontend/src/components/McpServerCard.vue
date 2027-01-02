<script setup>
// Adds servers to the library or the organization catalog, or changes one (#1001). Used by Settings and by a project.
import McpDraftsEditor from './McpDraftsEditor.vue'
import { computed, ref } from 'vue'
import { api } from '../api.js'
import { mcpNameProblem } from '../lib/mcp-names.js'
import { createDraft, textOf } from '../lib/mcp-draft.js'

const props = defineProps({
  item: { type: Object, default: null },
  items: { type: Array, default: () => [] },
  org: { type: Boolean, default: false }
})
// stored: one is in the library, more may follow. done: all are. pending: stored, and the hub goes on updating routines.
const emit = defineEmits(['stored', 'done', 'pending', 'cancel'])
const busy = defineModel('busy', { type: Boolean, default: false })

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

const isApi = ref(props.item?.kind === 'api')
const drafts = ref([props.item ? createDraft({ name: props.item.name, description: props.item.description || '', text: isApi.value ? '' : props.item.configJson || '' }) : createDraft()])
// An API entry has no draft text that would say that its name is a saved one.
if (props.item) drafts.value[0].savedName = props.item.name
const at = ref(0)
const form = ref({ ...parseApiConfig(isApi.value ? props.item.configJson : ''), secret: '' })
const formError = ref('')
const editor = ref(null)
const chosen = computed(() => drafts.value.filter(one => one.include))
const stored = computed(() => `Stored as written in ${props.org ? 'the organization catalog' : 'your library'}. The agent of every session with this server can read the values, and so can the agents of people you share it with.`)

function buildApiSecretJson(secret) {
  const trimmed = secret.trim()
  if (!trimmed) return null
  return trimmed.startsWith('{') ? trimmed : JSON.stringify({ token: trimmed })
}

function apiPayload() {
  const name = drafts.value[0].name.trim(), description = drafts.value[0].description.trim()
  const { specUrl, specType, baseUrl, secret } = Object.fromEntries(Object.entries(form.value).map(([key, value]) => [key, value.trim()]))
  if (!props.org && !props.item?.id)
    return { name, description, specUrl, specType: specType || 'auto', save: true, ...(baseUrl ? { baseUrl } : {}), ...(secret ? { secret } : {}) }
  const secretJson = buildApiSecretJson(secret)
  return { name, description, kind: 'api', configJson: JSON.stringify({ specType: specType || 'auto', specUrl, ...(baseUrl ? { baseUrl } : {}) }),
    // Left out, an existing secret stays.
    ...(secretJson ? { secretJson } : {}) }
}
async function store(payload) {
  if (props.org) return props.item?.id ? api.updateAdminMcpServer(props.item?.id, payload) : api.createAdminMcpServer(payload)
  if (props.item?.id) return api.updateMcpServer(props.item?.id, payload)
  return payload.kind ? api.createMcpServer(payload) : api.createMcpServerFromApi(payload)
}

async function save() {
  formError.value = ''
  if (isApi.value) {
    const draft = drafts.value[0]
    draft.errors = {}
    if (!draft.name.trim()) draft.errors = { name: 'Name is required.' }
    else if (mcpNameProblem(draft.name, draft.savedName)) draft.errors = { name: mcpNameProblem(draft.name, draft.savedName) }
    if (!form.value.specUrl.trim()) formError.value = 'Spec URL is required for an API entry.'
    if (draft.errors.name || formError.value) return editor.value.toFirstError()
  } else {
    if (!editor.value.check(chosen.value)) return
    if (!chosen.value.length) { formError.value = 'Tick at least one server.'; return }
  }
  busy.value = true
  try {
    if (isApi.value) emit('stored', await store(apiPayload()))
    // One after the other: what is saved leaves the list, so a second try does not save it twice.
    else for (const one of [...chosen.value]) {
      at.value = drafts.value.indexOf(one)
      emit('stored', await store({ name: one.name.trim(), description: one.description.trim(), kind: 'raw', configJson: textOf(one) }))
      if (drafts.value.length === 1) break
      const left = drafts.value.filter(other => other !== one)
      at.value = 0
      drafts.value = left
    }
    emit('done')
  } catch (e) {
    if (e.code === 'routine_mcp_pending') emit('pending', e)
    else formError.value = String(e.message || e)
  }
  finally { busy.value = false }
}
</script>

<template>
  <form class="card form-card" data-mcp-form novalidate @submit.prevent="save">
    <h4>{{ item ? 'Edit MCP server' : 'New MCP server' }}</h4>
    <McpDraftsEditor ref="editor" v-model:drafts="drafts" v-model:at="at" v-model:is-api="isApi" :editing="!!item" :others="items" :own-id="item?.id ?? null" :stored="stored" api describe>
      <template #api>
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
          <label>Secret <span class="dim">— optional bearer/token{{ item ? '; leave empty to keep' : '' }}</span></label>
          <input v-model="form.secret" data-mcp-secret type="password" autocomplete="off" placeholder="token or JSON object" />
        </div>
      </template>
    </McpDraftsEditor>
    <p v-if="formError" class="err" role="alert" data-mcp-form-error>{{ formError }}</p>
    <div class="row">
      <button type="button" :disabled="busy" @click="$emit('cancel')">Cancel</button>
      <button type="submit" class="primary" data-mcp-save :disabled="busy">{{ busy ? 'Saving…' : drafts.length > 1 ? `Save ${chosen.length} servers` : 'Save' }}</button>
    </div>
  </form>
</template>

<style scoped>
.row { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
.form-card { padding: 18px 20px; margin-bottom: 16px; }
.form-card h4 { margin: 0 0 12px; font-size: 15px; }
.dim { color: var(--faint); font-weight: 400; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
@media (pointer: coarse) { button, .field > input, .field > select { min-height: 44px; } }
</style>
