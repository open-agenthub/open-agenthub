<script setup>
import { computed, ref, watch } from 'vue'
import { api } from '../api.js'

const props = defineProps({ session: Object, saved: Array })
const blocked = defineModel({ type: Array, required: true })
const builtins = [
  ['agenthub_files', 'Files', 'Read, store and present files in the session’s Files.'],
  ['agenthub_browser', 'Browser', 'Control the integrated browser.'],
  ['agenthub_network', 'Network', 'Request access to network ports.'],
  ['agenthub_sessions', 'Sessions', 'Coordinate sessions, ask for decisions or secrets and start helper containers.'],
  ['skill-library', 'Skill library', 'Search, download and upload skills.']
]
const library = ref([])
const projects = ref([])
const incomplete = ref(false)
watch(() => props.session.id, async (_, previous, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  library.value = []
  projects.value = []
  incomplete.value = false
  // Suggestions are optional. A failed lookup must never remove a saved restriction.
  const [servers, groups] = await Promise.allSettled([
    props.session.mcpServerIds?.length ? api.mcpServers() : [],
    props.session.projectId ? api.listProjects() : []
  ])
  if (!current) return
  library.value = servers.value || []
  projects.value = groups.value || []
  incomplete.value = [servers, groups].some(result => result.status === 'rejected')
}, { immediate: true })

const configured = computed(() => {
  const names = new Set()
  try {
    const inline = JSON.parse(props.session.mcpConfigJson || '{}')?.mcpServers
    if (inline && !Array.isArray(inline) && typeof inline === 'object')
      for (const name of Object.keys(inline)) names.add(name)
  } catch { /* The other sources and manually entered names still work. */ }
  for (const s of library.value) if (props.session.mcpServerIds?.includes(s.id)) names.add(s.name)
  const project = projects.value.find(p => p.id === props.session.projectId)
  for (const s of project?.mcpServers || []) if (s.name) names.add(s.name)
  for (const [name] of builtins) names.delete(name)
  return names
})
// Keep unchecked rows until Save so a mistaken click can be undone.
const rows = computed(() => [...new Set([...configured.value, ...props.saved])]
  .filter(name => !builtins.some(([id]) => id === name)))
</script>

<template>
  <fieldset>
    <legend>Block servers</legend>
    <p v-if="incomplete" role="status">Some server names could not be loaded. Saved blocks are still listed.</p>
    <label v-for="name in rows" :key="name">
      <input v-model="blocked" type="checkbox" :value="name" />
      <span>{{ name }} <small v-if="!configured.has(name)">· {{ incomplete ? 'could not verify' : 'not found in this session now' }}</small></span>
    </label>
    <p>Blocking a built-in takes these tools away from the agent, if available.</p>
    <label v-for="[name, title, action] in builtins" :key="name">
      <input v-model="blocked" type="checkbox" :value="name" />
      <span>{{ title }} <small>({{ name }})</small><small class="action">{{ action }}</small></span>
    </label>
  </fieldset>
</template>

<style scoped>
fieldset { padding: 0; border: 0; margin: 10px 0; min-width: 0; font-size: 13px; }
legend { font-weight: 600; padding: 0; }
label { display: flex; align-items: center; gap: 10px; min-height: 28px; margin: 4px 0; cursor: pointer; overflow-wrap: anywhere; }
label:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
input { flex: none; width: auto; }
small, p { font-size: 12px; color: var(--muted-2); line-height: 1.5; }
p { margin: 8px 0; }
.action { display: block; }
@media (pointer: coarse), (max-width: 760px) { label { min-height: 44px; } }
</style>
