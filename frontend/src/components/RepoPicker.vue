<script setup>
import { nextTick, ref, onBeforeUnmount, onMounted, watch } from 'vue'
import { watchResume } from '../lib/reconnect.js'
import { api, config } from '../api.js'
import { repoShortName } from '../lib/text.js'
import { repositoryKey } from '../lib/repository-settings.js'

// v-model: array of { url, branch, providerId }
const props = defineProps({ modelValue: { type: Array, default: () => [] } })
const emit = defineEmits(['update:modelValue', 'connected', 'listed'])

const repos = ref([...props.modelValue])
watch(repos, v => emit('update:modelValue', v), { deep: true })

const providers = ref([])          // connected git providers
const provider = ref('')           // selected provider id for search
const query = ref('')
const results = ref([])
const searching = ref(false)
const error = ref('')
const manualUrl = ref('')
const manualBranch = ref('')
let debounce
// Only the newest answer counts: a slow one belongs to another account or an older search.
let searches = 0
let loads = 0

async function loadProviders() {
  if (!config.gitEnabled) return
  const load = ++loads
  try {
    const all = await api.gitProviders()
    if (load !== loads) return
    providers.value = all.filter(p => p.connected)
    emit('connected', providers.value.length > 0)
    // Setting another provider searches by itself (the watcher below).
    if (!providers.value.some(p => p.id === provider.value)) provider.value = providers.value[0]?.id || ''
  } catch (e) { /* ignore — manual entry still works */ }
}
onMounted(loadProviders)
// An account connected in another tab shows up on the way back. The same provider can now belong to
// another account or see other repositories, which no watcher notices, so its list is read again too.
// What was ticked stays: it is the person's choice, and the clone says if it is out of reach.
onBeforeUnmount(watchResume(async () => {
  const before = provider.value
  await loadProviders()
  if (provider.value && provider.value === before) void search({ quiet: true })
}))
onBeforeUnmount(() => { clearTimeout(debounce); searches++; loads++ })

watch([query, provider], (now, [, before]) => {
  clearTimeout(debounce)
  searches++
  if (provider.value !== before) results.value = []
  debounce = setTimeout(search, 250)
})

async function search({ quiet = false } = {}) {
  if (!provider.value) return
  const id = ++searches
  // Without the line "Searching…" on every return to the tab, which would push the list down.
  searching.value = !quiet; error.value = ''
  try {
    const found = await api.gitProjects(provider.value, query.value)
    if (id === searches) results.value = found
  } catch (e) {
    if (id === searches) { error.value = String(e.message || e); results.value = [] }
  } finally { if (id === searches) searching.value = false }
}

function isSelected(url) { return repos.value.some(r => r.url === url) }
function toggle(p) {
  const i = repos.value.findIndex(r => r.url === p.url)
  if (i >= 0) repos.value.splice(i, 1)
  else repos.value.push({ url: p.url, branch: p.defaultBranch || null, providerId: p.providerId })
}
const root = ref(null)
// The button that had the focus is gone; the next one takes it, or the first field.
async function removeRepo(i) {
  repos.value.splice(i, 1)
  await nextTick()
  const left = root.value?.querySelectorAll('.chip .x') || []
  ;(left[Math.min(i, left.length - 1)] || root.value?.querySelector('input'))?.focus()
}
function addManual() {
  const url = manualUrl.value.trim()
  if (!url || isSelected(url)) { manualUrl.value = ''; return }
  repos.value.push({ url, branch: manualBranch.value.trim() || null, providerId: null })
  manualUrl.value = ''; manualBranch.value = ''
  void findListed(url)
}
// A pasted address of a repository that a connected account lists counts like one that was picked there.
async function findListed(url) {
  const key = repositoryKey(url)
  if (!key) return
  for (const { id } of providers.value) {
    try {
      if ((await api.gitProjects(id, key.split('/').pop())).some(project => repositoryKey(project.url) === key)) { emit('listed', key); return }
    } catch { /* Not listed, as far as we can tell. */ }
  }
}
</script>

<template>
  <div ref="root" class="picker">
    <!-- selected repos -->
    <div v-if="repos.length" class="chips">
      <span v-for="(r, i) in repos" :key="r.url + i" class="chip">
        {{ repoShortName(r.url) }}<span v-if="r.branch" class="br">@{{ r.branch }}</span>
        <button type="button" class="x" :aria-label="`Remove ${repoShortName(r.url)}`" :title="`Remove ${repoShortName(r.url)}`" @click="removeRepo(i)">✕</button>
      </span>
    </div>

    <!-- search a connected provider -->
    <div v-if="providers.length" class="search">
      <select v-if="providers.length > 1" v-model="provider">
        <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.displayName }}</option>
      </select>
      <input v-model="query" :placeholder="`Search ${providers.find(p=>p.id===provider)?.displayName || 'repositories'}…`" />
    </div>
    <div v-if="providers.length" class="results">
      <p v-if="searching" class="muted">Searching…</p>
      <p v-else-if="error" class="err">{{ error }}</p>
      <p v-else-if="!results.length" class="muted">No matching repositories.</p>
      <label v-for="p in results" :key="p.url" class="result">
        <input type="checkbox" :checked="isSelected(p.url)" @change="toggle(p)" />
        <span class="full">{{ p.fullName }}</span>
        <span v-if="p.defaultBranch" class="db">{{ p.defaultBranch }}</span>
      </label>
    </div>
    <p v-else-if="config.gitEnabled" class="muted">
      No connected Git account — connect one under Settings → Connections, or add a repo URL manually below.
    </p>

    <!-- manual URL (fallback / SSH / anonymous) -->
    <div class="manual">
      <input v-model="manualUrl" :placeholder="`${providers.length ? '…or paste' : 'Paste'} a clone URL (git@… or https://…)`" aria-label="Clone URL" @keyup.enter="addManual" />
      <input v-model="manualBranch" class="branch" placeholder="branch" aria-label="Branch" @keyup.enter="addManual" />
      <button @click="addManual">Add</button>
    </div>
  </div>
</template>

<style scoped>
.picker { display: flex; flex-direction: column; gap: 10px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { display: inline-flex; align-items: center; gap: 6px; font-family: var(--mono); font-size: 12px; background: var(--panel-2); border: 1px solid var(--border); border-radius: 999px; padding: 2px 4px 2px 12px; }
.chip .br { color: var(--muted); }
.chip .x { background: none; border: none; color: var(--muted); display: grid; place-items: center; width: 24px; height: 24px; min-height: 0; padding: 0; border-radius: 999px; font-size: 12px; }
.chip .x:hover { color: var(--danger); border: none; }
.search { display: flex; gap: 8px; }
.search select { flex: none; width: auto; }
.results { max-height: 180px; overflow-y: auto; border: 1px solid var(--border); border-radius: 8px; padding: 4px; }
.result { display: flex; align-items: center; gap: 8px; min-height: 30px; margin: 0; padding: 4px 8px; font-size: 13px; cursor: pointer; border-radius: 6px; }
.result:hover { background: var(--panel-2); }
.result input { width: auto; }
.result .full { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.result .db { font-family: var(--mono); font-size: 10px; color: var(--muted); }
.manual { display: flex; gap: 8px; }
.manual .branch { flex: none; width: 110px; }
.muted { color: var(--muted); font-size: 12px; margin: 4px 0; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
@media (pointer: coarse), (max-width: 760px) {
  .chip { padding-block: 0; }
  .chip .x { width: 44px; height: 44px; }
  .result { min-height: 44px; }
  .results { max-height: 240px; }
}
@media (max-width: 760px) { .manual { flex-wrap: wrap; } .manual input:first-child { flex-basis: 100%; } .manual .branch { flex: 1; } }
</style>
