<script setup>
import ActionDialog from './ActionDialog.vue'
const actionDialog = ref(null)
import { computed, ref, watch } from 'vue'
import { api } from '../api.js'
import { MCP_CUT_OFF } from '../lib/project-mcp.js'
import { groupSessions } from '../lib/projects.js'
import MoveSessionDialog from './MoveSessionDialog.vue'
import { reorderSessions } from '../lib/session-order.js'
import SessionMenu from './workspace/SessionMenu.vue'
import SessionList from './SessionList.vue'
import ProjectSettingsDialog from './ProjectSettingsDialog.vue'
import ProjectShareDialog from './ProjectShareDialog.vue'

const props = defineProps({ projects: Array, sessions: Array, active: String, query: { type: String, default: '' } })
const emit = defineEmits(['new', 'select', 'remove', 'resume', 'pause', 'edit', 'duplicate', 'share', 'projects-changed'])
const storageKey = 'agenthub.sidebar.collapsed'
function loadCollapsed() {
  try {
    const ids = JSON.parse(localStorage.getItem(storageKey))
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === 'string'))
  } catch { /* Storage can be unavailable in private browsing. */ }
  return new Set()
}
const collapsed = ref(loadCollapsed())
const searchCollapsed = ref(new Set())
watch(() => props.query, () => { searchCollapsed.value = new Set() })
// The project whose secret selection is being edited, or null.
const secretsFor = ref(null)
async function secretsSaved() { secretsFor.value = null; await changed() }
// The sidebar group is a projection without the selection; the dialog needs the project itself.
function openSecrets(group) { secretsFor.value = (props.projects || []).find(project => project.id === group.id) || null }
// The project whose shares are open (#409), or null.
const shareFor = ref(null)
function openShare(group) { shareFor.value = (props.projects || []).find(project => project.id === group.id) || null }
const groups = computed(() => {
  const result = groupSessions(props.projects, props.sessions, props.query)
  if (!props.query && !result.some(g => g.id === 'ungrouped')) result.push({ id: 'ungrouped', name: 'No project', sessions: [] })
  return result
})
const organizing = ref(null)
const orderBusy = ref(false)
const orderError = ref('')
function organize(id, target) {
  const session = props.sessions.find(s => s.id === id && (!s.accessRole || s.accessRole === 'Owner'))
  if (session) organizing.value = { session, target }
}
function dragSession(event, id) {
  event.dataTransfer.setData('application/x-agenthub-session', id)
  event.dataTransfer.effectAllowed = 'move'
}
async function saveOrder(id, beforeId) {
  if (orderBusy.value) return
  orderBusy.value = true; orderError.value = ''
  try { await api.setSessionOrder(reorderSessions(props.sessions, id, beforeId)); await changed() }
  catch (e) { orderError.value = String(e.message || e) }
  finally { orderBusy.value = false }
}
function dropSession(event, projectId, beforeId = null) {
  const id = event.dataTransfer.getData('application/x-agenthub-session')
  const session = props.sessions.find(s => s.id === id && (!s.accessRole || s.accessRole === 'Owner'))
  if (!session || projectId === 'shared') return
  const target = projectId === 'ungrouped' ? '' : projectId
  if ((session.projectId || '') !== target) organize(id, target)
  else saveOrder(id, beforeId)
}

function isCollapsed(id) { return (props.query.trim() ? searchCollapsed.value : collapsed.value).has(id) }
function toggleGroup(id) {
  const next = new Set(props.query.trim() ? searchCollapsed.value : collapsed.value)
  next.has(id) ? next.delete(id) : next.add(id)
  if (props.query.trim()) { searchCollapsed.value = next; return }
  collapsed.value = next
  try { localStorage.setItem(storageKey, JSON.stringify([...next])) } catch { /* Keep the in-memory choice. */ }
}
async function changed() { emit('projects-changed') }
function createProject() {
  actionDialog.value.open({ title: 'New project', field: 'name', action: 'Create project',
    run: async name => { await api.createProject({ name, color: null }); await changed() } })
}
function rename(project) {
  actionDialog.value.open({ title: 'Rename project', field: 'name', initial: project.name, action: 'Rename',
    run: async name => { await api.updateProject(project.id, { name }); await changed() } })
}
function recolor(project) {
  actionDialog.value.open({ title: `Color for “${project.name}”`, field: 'color', initial: project.color, action: 'Save color',
    run: async color => {
      await api.updateProject(project.id, { color })
      await changed()
    } })
}
async function reorder(project, direction) {
  const ordered = [...(props.projects || [])].sort((a, b) => a.sortOrder - b.sortOrder)
  const index = ordered.findIndex(item => item.id === project.id)
  const other = ordered[index + direction]
  if (!other) return
  await Promise.all([
    api.updateProject(project.id, { sortOrder: other.sortOrder }),
    api.updateProject(other.id, { sortOrder: project.sortOrder })
  ])
  await changed()
}
function removeProject(project) {
  const full = props.projects.find(p => p.id === project.id)
  const servers = full?.mcpServers?.length ? ` They lose its MCP servers. ${MCP_CUT_OFF}` : ''
  actionDialog.value.open({ title: `Delete project “${project.name}”?`, action: 'Delete project', focusAfter: '.new-project', cancel: 'Keep', danger: true,
    message: 'Its sessions stay, without a project.' + servers, run: () => deleteProject(project) })
}
async function deleteProject(project) {
  orderError.value = ''
  try { await api.deleteProject(project.id) }
  catch (e) { throw new Error(`“${project.name}” was not deleted: ${e.message || e}`) }
  // Also after a failure: the project may be marked and the list offers recovery.
  finally { await changed() }
}
async function finishDeletion(project) {
  try { await deleteProject(project) }
  catch (e) { orderError.value = e.message }
}
async function keepProject(project) {
  orderError.value = ''
  try { await api.keepProject(project.id) }
  catch (e) { orderError.value = `“${project.name}”: ${e.message || e}` }
  await changed()
}
</script>

<template>
  <div class="project-groups">
    <section v-for="group in groups" :key="group.id" class="project-group">
      <header class="group-head" :data-project-drop="group.id" @dragover.prevent @drop.prevent="dropSession($event, group.id)">
        <button class="group-title" :data-toggle-group="group.id" :aria-expanded="!isCollapsed(group.id)" @click="toggleGroup(group.id)"><span class="chevron">{{ isCollapsed(group.id) ? '▸' : '▾' }}</span><i v-if="group.color" :style="{ background: group.color }"></i><span class="project-name" :title="group.name">{{ group.name }}</span> <small>{{ group.sessions.length }}</small></button>
        <div v-if="group.id !== 'shared' && group.id !== 'ungrouped'" class="group-controls">
          <button v-if="!group.deleting" type="button" class="add-session" :data-project-new="group.id" :title="`New task in ${group.name}`"
            :aria-label="`New task in ${group.name}`" @click="$emit('new', group.id)">+</button>
          <SessionMenu placement="sidebar" :label="`More actions for ${group.name}`" :data-project-menu="group.id">
            <template #trigger><span aria-hidden="true">⋯</span></template>
            <button data-menu-closes @click="reorder(group, -1)">Move up</button>
            <button data-menu-closes @click="reorder(group, 1)">Move down</button>
            <button data-menu-closes @click="rename(group)">Rename</button>
            <button data-menu-closes @click="recolor(group)">Color</button>
            <button data-menu-closes :data-project-secrets-open="group.id" @click="openSecrets(group)">Project settings</button>
            <button data-menu-closes :data-project-share-open="group.id" @click="openShare(group)">Share project</button>
            <button data-menu-closes class="delete" @click="removeProject(group)">Delete project</button>
          </SessionMenu>
        </div>
      </header>
      <p v-if="group.deleting" class="deleting" :data-project-deleting="group.id">
        <span>Being deleted. It takes no sessions and gives no MCP servers.</span>
        <button type="button" data-project-delete-retry @click="finishDeletion(group)">Finish deleting</button>
        <button type="button" data-project-keep @click="keepProject(group)">Keep project</button>
      </p>
      <template v-if="group.projects && !isCollapsed(group.id)">
        <section v-for="project in group.projects" :key="project.id" class="shared-project">
          <header class="group-head">
            <button type="button" class="group-title" :data-toggle-group="project.id" :title="project.name"
              :aria-expanded="!isCollapsed(project.id)" @click="toggleGroup(project.id)">
              <span class="chevron">{{ isCollapsed(project.id) ? '▸' : '▾' }}</span>
              <span class="shared-name">{{ project.name }}</span><small>{{ project.sessions.length }}</small>
            </button>
          </header>
          <SessionList v-if="!isCollapsed(project.id)" :sessions="project.sessions" :active="active" @select="$emit('select', $event)" />
        </section>
      </template>
      <SessionList v-else-if="!isCollapsed(group.id) && group.sessions.length" :sessions="group.sessions" :active="active" @organize="organize" @drag-session="dragSession" @drop-session="(event, session) => dropSession(event, group.id, session.id)" @select="$emit('select', $event)" @remove="$emit('remove', $event)" @resume="$emit('resume', $event)" @pause="$emit('pause', $event)" @edit="$emit('edit', $event)" @duplicate="$emit('duplicate', $event)" @share="$emit('share', $event)" />
    </section>
    <p v-if="orderError" role="alert">{{ orderError }}</p>
    <!-- A closed phone drawer must never hide a modal that still owns keyboard focus. -->
    <Teleport to="body">
      <ActionDialog ref="actionDialog" />
      <MoveSessionDialog v-if="organizing" :session="organizing.session" :target="organizing.target" :projects="projects" :sessions="sessions" @close="organizing = null" @changed="changed" @reorder="saveOrder" />
    </Teleport>
    <p v-if="!groups.length" class="none">No matching sessions.</p>
    <button class="new-project" @click="createProject">+ New project</button>
    <ProjectSettingsDialog v-if="secretsFor" :project="secretsFor" @close="secretsFor = null" @updated="changed" @saved="secretsSaved" />
    <ProjectShareDialog v-if="shareFor" :project="shareFor" @close="shareFor = null" />
  </div>
</template>

<style scoped>
.shared-project .group-head { padding-left: 16px; }
.shared-name { overflow: hidden; text-overflow: ellipsis; }
.project-groups { padding-bottom: 8px; }
.project-group { margin: 0 0 14px; }
.group-head { display: flex; align-items: center; justify-content: space-between; padding: 2px 8px 2px 8px; color: var(--muted); font-size: 13px; font-weight: 500; }
.group-title { display: flex; align-items: center; gap: 7px; padding: 2px 4px; border: 0; background: none; color: inherit; font-size: inherit; font-weight: inherit; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.group-title:hover { border: 0; background: none; color: var(--muted); }
.chevron { width: 10px; }
.group-title i { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; }
small { font-weight: 400; color: var(--faint); }
.group-head { position: relative; }
.project-name { overflow: hidden; text-overflow: ellipsis; }
/* Like session actions, take space from the title only while visible. Hidden buttons stay in
   tab order so reverse navigation can enter the row through More. */
.group-controls { display: flex; flex: none; position: absolute; right: 8px; opacity: 0; pointer-events: none; }
.group-head:hover .group-controls, .group-head:focus-within .group-controls { position: static; opacity: 1; pointer-events: auto; }
.add-session, .group-controls :deep(.menu-btn) {
  position: relative; width: 24px; height: 24px; border-radius: 6px; border: 0; padding: 0;
  background: none; color: var(--muted-3); font-size: 18px; line-height: 1;
}
.add-session::before, .group-controls :deep(.menu-btn)::before { content: ''; position: absolute; inset: 0; }
.add-session:hover, .group-controls :deep(.menu-btn:hover) { background: var(--border-2); color: var(--text); }
.group-controls :deep(.panel) { min-width: max-content; }
.group-controls [data-menu-closes] { padding: 7px 10px; text-align: left; border: none; background: none; color: var(--text); font-size: 12px; }
.group-controls [data-menu-closes]:is(:hover, :focus-visible) { background: var(--panel-2); }
.group-controls .delete[data-menu-closes] { color: var(--danger); }
.deleting { display: flex; flex-wrap: wrap; gap: 6px 8px; margin: 2px 12px 6px; color: var(--muted); font-size: 12px; line-height: 1.45; }
.deleting span { flex: 1 1 100%; }
.deleting button { min-height: 28px; padding: 3px 10px; font-size: 12px; }
.none { color: var(--muted-3); font-size: 13px; text-align: center; padding: 16px; }
.new-project { display: block; border: 0; background: none; color: var(--muted); font-size: 13px; font-weight: 500; padding: 6px 12px; }
.new-project:hover { color: var(--muted); background: none; }
/* Target sizes (#654): 24 px with a pointer, 44 px on a phone, where this list is the drawer. */
.group-title, .new-project, .group-controls button { min-height: 24px; min-width: 24px; }
@media (hover: none), (pointer: coarse), (max-width: 760px) {
  .group-controls { position: static; opacity: 1; pointer-events: auto; }
  .group-title, .new-project, .group-controls button, .group-controls :deep(.menu-btn) { min-width: 44px; min-height: 44px; }
  .deleting button { min-height: 44px; }
  .group-controls :deep(.panel) { max-height: 30dvh; }
}
</style>
