<script setup>
import ActionDialog from './ActionDialog.vue'
import McpServerCard from './McpServerCard.vue'
import { computed, nextTick, ref, onMounted } from 'vue'
import { MCP_CUT_OFF } from '../lib/project-mcp.js'
import { api } from '../api.js'
import { hasLiteralMcpValues, LITERAL_WARNING } from '../lib/mcp-literals.js'
import { toFillIn } from '../lib/mcp-entry.js'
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
const editing = ref(null)
const addButton = ref(null)
function openWith(item) {
  editing.value = item
  formOpen.value = true
}
// The button that closed the form is gone with it, so the keyboard goes on where the form was opened.
async function close() {
  formOpen.value = false
  await nextTick()
  addButton.value?.focus()
}
async function done() { await close(); await load() }
async function pending(e) { await close(); await savedButPending(e) }
// Only an entry of one's own has its configuration here.
function savedOpenItems(item) {
  if (item.kind === 'api' || !item.configJson) return 0
  try { return toFillIn(JSON.parse(item.configJson)).length } catch { return 0 }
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
        <button ref="addButton" class="primary" data-mcp-add @click="openWith(null)">Add MCP server</button>
      </div>
      <McpServerCard v-else :key="editing?.id ?? 'new'" :item="editing" :items="items" :org="isOrg" @stored="editing || load()" @done="done" @pending="pending" @cancel="close" />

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
              <button data-mcp-edit @click="openWith(item)">Edit</button>
              <button class="danger" data-mcp-delete @click="remove(item)">Delete</button>
            </div>
          </div>
          <div v-if="canShare(item) && shareOpenId === item.id" data-mcp-share-controls>
            <p v-if="item.kind !== 'api' && hasLiteralMcpValues(item.configJson)" class="literal-warning" role="note" data-mcp-literal-warning>{{ LITERAL_WARNING }}</p>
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
.row { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
.row.start { justify-content: flex-start; margin-bottom: 16px; }
.pill.open { color: var(--warn); }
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
@media (pointer: coarse) { .item-actions button { min-height: 44px; } }
</style>
