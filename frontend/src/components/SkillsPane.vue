<script setup>
import ActionDialog from './ActionDialog.vue'
import { ref, computed, inject, nextTick, onMounted, watch } from 'vue'
import { api } from '../api.js'
import { isLicenseError } from '../lib/license.js'
import LibraryShareControls from './LibraryShareControls.vue'
import LicenseGate from './LicenseGate.vue'

// Skill library (SKILL.md files) — personal or per project, versioned on every
// save and searchable. Own skills are editable, shared ones read-only.
// Non-admins get a "publish to everyone" toggle when the admin has enabled
// user skill publishing (enterprise).
const actionDialog = ref(null)
const props = defineProps({ isAdmin: { type: Boolean, default: false } })

const SKILL_TEMPLATE = `---
name: my-skill
description: One line on when the agent should use this skill.
---

Write the instructions for the agent here.
`

const items = ref([])
const loading = ref(true)
const error = ref('')

const projects = ref([])
const projectNames = computed(() =>
  Object.fromEntries(projects.value.map(p => [p.id, p.name])))

async function load() {
  loading.value = true; error.value = ''
  try { items.value = await api.skills() }
  catch (e) { error.value = String(e.message || e) }
  finally { loading.value = false }
}

async function loadProjects() {
  try { projects.value = await api.listProjects() }
  catch { projects.value = [] }
}

// --- search (server-side: full-text + optional vector similarity) ---
const query = ref('')
const searching = ref(false)
const searchResults = ref(null) // null = not searching, [] = no hits
let searchTimer = null

watch(query, () => {
  clearTimeout(searchTimer)
  const q = query.value.trim()
  if (!q) { searchResults.value = null; return }
  searchTimer = setTimeout(runSearch, 250)
})

async function runSearch() {
  const q = query.value.trim()
  if (!q) { searchResults.value = null; return }
  searching.value = true
  try {
    const hits = await api.searchSkills(q)
    // Keep the row shape of the plain listing (search hits carry no timestamps
    // for shared items we cannot see — merge with the loaded list by id).
    const byId = Object.fromEntries(items.value.map(i => [i.id, i]))
    searchResults.value = hits.map(h => byId[h.id] || h)
  } catch (e) { error.value = String(e.message || e) }
  finally { searching.value = false }
}

const visible = computed(() => searchResults.value ?? items.value)

// --- optional "publish to everyone" toggle (non-admin owners) ---
// Hidden entirely when the enterprise endpoints answer 402 or the admin
// switched user publishing off.
const publishEnabled = ref(false)
const publishState = ref({}) // skill id -> currently published to everyone
const publishError = ref('')
// The toggle only appears once the settings endpoint answered, i.e. with a license; a 402 on
// the toggle itself means the license lapsed since — the gate says so instead of an error line.
const publishLocked = ref(false)

async function loadPublishing() {
  if (props.isAdmin) return // admins use the full sharing expander instead
  try {
    const settings = await api.librarySettings()
    publishEnabled.value = !!settings.userSkillPublishing
  } catch { publishEnabled.value = false; return }
  if (!publishEnabled.value) return
  for (const item of items.value.filter(i => i.mine)) {
    try { publishState.value[item.id] = !!(await api.libraryShares('skills', item.id)).all }
    catch { /* keep the toggle usable with an unknown initial state */ }
  }
}

const skillToEdit = inject('skillToEdit', null)
onMounted(async () => {
  const id = skillToEdit?.value
  if (id) { skillToEdit.value = null; void openEdit({ id }).then(() => { if (editingId.value === id) return focusOn(contentField) }) }
  await Promise.all([load(), loadProjects()]); await loadPublishing()
})

async function togglePublish(item, e) {
  const on = e.target.checked
  publishError.value = ''
  try {
    await api.setLibraryShares('skills', item.id, { all: on, users: [], groups: [] })
    publishState.value[item.id] = on
  } catch (err) {
    e.target.checked = !on
    publishState.value[item.id] = !on
    if (isLicenseError(err)) { publishLocked.value = true; return }
    publishError.value = err.status === 403 ? 'Publishing is not allowed on this instance.'
      : String(err.message || err)
  }
}

// --- inline create / edit form ---
const formOpen = ref(false)
const editingId = ref(null)
const form = ref({ name: '', description: '', content: '', projectId: '', comment: '' })
// Extra files (scripts, templates) of the edited skill — read-only in the UI;
// saving without a files payload keeps them (agents manage them via MCP).
const formFiles = ref([])
const formError = ref('')
const saving = ref(false)
// The version the text in the form is based on. The hub refuses the save once there is a newer one.
const baseVersion = ref(null)
// The newer version, next to what was typed: { version, savedBy, savedAt, comment, name, description, content, files, fileChanges }
const conflict = ref(null)
const gone = ref(false)
const notice = ref(null)
// The skill that waits for an answer, because the form still has unsaved text: the arguments of show().
const waiting = ref(null)
const question = ref(null), nameField = ref(null), contentField = ref(null)

// What the form held when it was opened; null = text that exists nowhere else. And the last form somebody asked for:
// a skill that is still loading must not replace the form that was opened after it.
let untouched = null, asked = 0
const dirty = () => formOpen.value && (gone.value || JSON.stringify(form.value) !== untouched)
function show(values, files, version, id) {
  editingId.value = id
  form.value = values
  formFiles.value = files
  baseVersion.value = version
  untouched = JSON.stringify(values)
  saving.value = false
  resetNotices()
  waiting.value = null
  formOpen.value = true
}
function cancel() { asked++; formOpen.value = false }

function resetNotices() { formError.value = ''; conflict.value = null; gone.value = false }
// A notice and its buttons come and go, so the focus is moved along; otherwise it falls back to the page.
async function focusOn(target) {
  await nextTick()
  target.value?.scrollIntoView?.({ block: 'center' })
  target.value?.focus({ preventScroll: true })
}
async function discard() { show(...waiting.value); await focusOn(contentField) }
async function keepEditing() { waiting.value = null; await focusOn(contentField) }

function fileChanges(before, after) {
  const old = new Map(before.map(f => [f.path, f.content])), now = new Map(after.map(f => [f.path, f.content]))
  return [
    ...after.filter(f => !old.has(f.path)).map(f => `${f.path} was added`),
    ...after.filter(f => old.has(f.path) && old.get(f.path) !== f.content).map(f => `${f.path} was changed`),
    ...before.filter(f => !now.has(f.path)).map(f => `${f.path} was removed`)
  ]
}

async function showNewer(id, stillHere) {
  try {
    const [now, versions] = await Promise.all([api.skill(id), api.skillVersions(id)])
    if (!stillHere()) return
    const saved = versions.find(v => v.version === now.version)
    conflict.value = {
      version: now.version, savedBy: saved?.createdBy, savedAt: saved?.createdAt, comment: saved?.comment,
      name: now.name, description: now.description || '', content: now.content || '', files: now.files || [],
      fileChanges: fileChanges(formFiles.value, now.files || [])
    }
  } catch (e) {
    if (!stillHere()) return
    if (e.status !== 404) {
      formError.value = `A newer version was saved meanwhile, but it could not be loaded: ${e.message || e} Nothing was overwritten. Save again to retry.`
      return
    }
    gone.value = true
  }
  await focusOn(notice)
}

// Either way the files stay as they are in the newer version: this form cannot change them.
function rebase() {
  baseVersion.value = conflict.value.version
  formFiles.value = conflict.value.files
  conflict.value = null
  return focusOn(contentField)
}
function useSaved() {
  const { name, description, content } = conflict.value
  Object.assign(form.value, { name, description, content, comment: '' })
  untouched = JSON.stringify(form.value)
  return rebase()
}
// Saves nothing by itself. The next save is compared with the version that was just shown.
const keepMine = rebase
// The files go with it: nobody else has them any more.
function saveAsNew() { editingId.value = null; baseVersion.value = null; gone.value = false; untouched = null; return focusOn(nameField) }

function openCreate() {
  asked++
  show({ name: '', description: '', content: SKILL_TEMPLATE, projectId: '', comment: '' }, [], null, null)
}

const GONE = 'This skill was deleted, or you can no longer open it.'

async function openEdit(item) {
  error.value = ''
  const mine = ++asked
  try {
    const full = await api.skill(item.id) // list rows carry no content
    // Asked now and not at the click, so that it also counts what was typed while this was loading.
    if (mine !== asked) return
    const next = [{
      name: full.name,
      description: full.description || '',
      content: full.content || '',
      projectId: full.projectId || '',
      comment: ''
    }, full.files || [], full.version ?? null, item.id]
    if (!dirty()) return show(...next)
    waiting.value = next
    await focusOn(question)
  } catch (e) { if (mine === asked) error.value = e.status === 404 ? GONE : String(e.message || e) }
}

async function save() {
  formError.value = ''
  const name = form.value.name.trim()
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
    formError.value = 'Name must be kebab-case: lowercase letters, digits and hyphens (e.g. review-checklist).'
    return
  }
  // The fields are read-only from here: whatever was typed after this point would not be in what is saved.
  saving.value = true
  // A save cannot be taken back, so nothing else opens, or asks to discard the text, before it has an answer.
  asked++
  const mine = form.value, id = editingId.value
  const stillHere = () => formOpen.value && form.value === mine
  try {
    const payload = {
      name,
      description: form.value.description.trim(),
      content: form.value.content,
      comment: form.value.comment.trim()
    }
    if (id) await api.updateSkill(id, { ...payload, baseVersion: baseVersion.value })
    else await api.createSkill({ ...payload, projectId: form.value.projectId || null, ...(formFiles.value.length ? { files: formFiles.value } : {}) })
    if (stillHere()) formOpen.value = false
    await load()
    if (searchResults.value) await runSearch()
  } catch (e) {
    if (!stillHere()) return
    if (id && e.code === 'skill_changed') await showNewer(id, stillHere)
    else if (id && e.status === 404) { gone.value = true; await focusOn(notice) }
    else formError.value = String(e.message || e)
  } finally { if (form.value === mine) saving.value = false }
}

function remove(item) {
  actionDialog.value.open({ title: `Delete skill “${item.name}”?`, action: 'Delete skill', focusAfter: '[data-skill-add], [data-skill-name]', cancel: 'Keep', danger: true,
    run: async () => {
      error.value = ''
      await api.deleteSkill(item.id); await load()
    } })
}

// --- per-item version history expander ---
const historyOpenId = ref(null)
const historyItems = ref([])
const historyError = ref('')
const historyPreview = ref(null) // { version, content }
const restoring = ref(false)

async function toggleHistory(item) {
  historyPreview.value = null
  historyError.value = ''
  if (historyOpenId.value === item.id) { historyOpenId.value = null; return }
  historyOpenId.value = item.id
  historyItems.value = []
  try { historyItems.value = await api.skillVersions(item.id) }
  catch (e) { historyError.value = String(e.message || e) }
}

async function previewVersion(item, version) {
  historyError.value = ''
  if (historyPreview.value?.version === version) { historyPreview.value = null; return }
  try {
    const detail = await api.skillVersion(item.id, version)
    historyPreview.value = { version, content: detail.content }
  } catch (e) { historyError.value = String(e.message || e) }
}

async function restoreVersion(item, version) {
  historyError.value = ''
  restoring.value = true
  try {
    await api.restoreSkillVersion(item.id, version)
    await load()
    historyItems.value = await api.skillVersions(item.id)
    historyPreview.value = null
  } catch (e) { historyError.value = e.status === 404 ? GONE : String(e.message || e) }
  finally { restoring.value = false }
}

// --- per-item sharing expander (admins, own items) ---
const shareOpenId = ref(null)
function toggleShare(item) {
  shareOpenId.value = shareOpenId.value === item.id ? null : item.id
}

function scopeLabel(item) {
  if (!item.mine) return null
  if (!item.projectId) return null
  return projectNames.value[item.projectId] || 'project'
}
</script>

<template>
  <div class="embed">
    <ActionDialog ref="actionDialog" />
    <div class="embed-inner">
      <h3 class="pane-head">Skills</h3>
      <p class="note">
        Reusable skills (SKILL.md) your agents can load in sessions — personal or scoped to a
        project, versioned on every save. Agents can also search and upload skills themselves
        through the built-in <span class="mono">skill-library</span> MCP server. Skills shared
        with you by other users are read-only.
      </p>

      <div class="row toolbar">
        <input
          v-model="query"
          data-skill-search
          class="search"
          placeholder="Search skills…" />
        <button v-if="!formOpen" class="primary" data-skill-add @click="openCreate">Add skill</button>
      </div>
      <div v-if="formOpen" class="card form-card" data-skill-form>
        <h4>{{ editingId ? 'Edit skill' : 'New skill' }}</h4>
        <div class="field"><label>Name <span class="dim">— kebab-case: lowercase letters, digits, hyphens</span></label><input ref="nameField" v-model="form.name" :readonly="saving" data-skill-name placeholder="review-checklist" class="mono" /></div>
        <div class="field"><label>Description <span class="dim">— optional</span></label><input v-model="form.description" :readonly="saving" data-skill-desc placeholder="When should the agent use it?" /></div>
        <div v-if="!editingId && projects.length" class="field">
          <label>Scope <span class="dim">— a project skill is only loaded into that project’s sessions</span></label>
          <select v-model="form.projectId" :disabled="saving" data-skill-project>
            <option value="">Personal (all my sessions)</option>
            <option v-for="p in projects" :key="p.id" :value="p.id">Project: {{ p.name }}</option>
          </select>
        </div>
        <div class="field">
          <label>Content <span class="dim">— SKILL.md markdown</span></label>
          <div :class="{ compare: conflict }">
            <textarea ref="contentField" v-model="form.content" :readonly="saving" data-skill-content class="content" aria-label="Content" :placeholder="SKILL_TEMPLATE"></textarea>
            <div v-if="conflict" class="saved">
              <strong>Saved as version {{ conflict.version }}</strong>
              <pre class="preview mono" tabindex="0" data-skill-saved-content>{{ conflict.content }}</pre>
            </div>
          </div>
        </div>
        <div v-if="conflict" ref="notice" tabindex="-1" class="conflict" role="alert" data-skill-conflict>
          <p>
            <strong>Version {{ conflict.version }} was saved after you opened this skill.</strong>
            <template v-if="conflict.savedBy"> By {{ conflict.savedBy }}, {{ new Date(conflict.savedAt).toLocaleString() }}<template v-if="conflict.comment">: {{ conflict.comment }}</template>.</template>
            Nothing was overwritten.
          </p>
          <p v-if="conflict.name !== form.name.trim()">Its name is <span class="mono">{{ conflict.name }}</span>.</p>
          <p v-if="conflict.description !== form.description.trim()">Its description is “{{ conflict.description }}”.</p>
          <p v-if="conflict.fileChanges.length" data-skill-file-changes>Files: {{ conflict.fileChanges.join(', ') }}. Both choices keep the files of version {{ conflict.version }}.</p>
          <div class="conflict-actions">
            <button type="button" data-skill-take @click="useSaved">Use the saved version</button>
            <button type="button" data-skill-keep @click="keepMine">Keep my text</button>
          </div>
        </div>
        <div v-if="gone" ref="notice" tabindex="-1" class="conflict" role="alert" data-skill-gone>
          <p><strong>This skill was deleted, or you can no longer edit it.</strong> Your text is still here. Nothing was saved.</p>
          <div class="conflict-actions"><button type="button" data-skill-as-new @click="saveAsNew">Make it a new skill</button></div>
        </div>
        <div v-if="formFiles.length" class="field" data-skill-files>
          <label>Files <span class="dim">— scripts &amp; assets, kept on save (agents manage them via the skill-library MCP)</span></label>
          <div class="file-chips">
            <span v-for="f in formFiles" :key="f.path" class="pill file mono">{{ f.path }}</span>
          </div>
        </div>
        <div v-if="editingId" class="field">
          <label>Change note <span class="dim">— optional, shown in the version history</span></label>
          <input v-model="form.comment" :readonly="saving" data-skill-comment placeholder="What changed and why?" />
        </div>
        <div v-if="waiting" ref="question" tabindex="-1" class="conflict" role="alert" data-skill-discard-question>
          <p><strong>Discard your changes?</strong> They are not saved. <span class="mono">{{ waiting[0].name }}</span> opens instead.</p>
          <div class="conflict-actions">
            <button type="button" data-skill-discard @click="discard">Discard</button>
            <button type="button" data-skill-keep-editing @click="keepEditing">Keep editing</button>
          </div>
        </div>
        <p v-if="formError" class="err" data-skill-form-error>{{ formError }}</p>
        <div class="row">
          <button data-skill-cancel @click="cancel">Cancel</button>
          <button class="primary" data-skill-save :disabled="saving || !!conflict || gone || !!waiting || !form.name.trim()" @click="save">{{ saving ? 'Saving…' : 'Save' }}</button>
        </div>
      </div>

      <p v-if="error" class="err">{{ error }}</p>
      <p v-if="publishError" class="err" data-skill-publish-error>{{ publishError }}</p>
      <LicenseGate v-if="publishLocked" class="gate" data-skill-publish-locked feature="Publishing skills to everyone" />
      <p v-if="loading" class="muted">Loading…</p>
      <p v-else-if="searching" class="muted">Searching…</p>
      <p v-else-if="searchResults && !visible.length" class="muted" data-skill-no-results>No skills match your search.</p>
      <p v-else-if="!visible.length" class="muted">No skills yet — add one to reuse it across sessions.</p>
      <div v-else class="list">
        <div v-for="item in visible" :key="item.id" class="card item" data-skill-row>
          <div class="item-row">
            <div class="item-info">
              <div>
                <span class="item-name mono">{{ item.name }}</span>
                <span class="pill version" data-skill-version>v{{ item.version }}</span>
                <span v-if="scopeLabel(item)" class="pill project" data-skill-project-pill>{{ scopeLabel(item) }}</span>
                <span v-if="!item.mine" class="pill shared" data-skill-shared>shared · {{ item.owner }}</span>
              </div>
              <div v-if="item.description" class="item-desc">{{ item.description }}</div>
            </div>
            <label v-if="!isAdmin && item.mine && publishEnabled" class="check pub">
              <input type="checkbox" :checked="!!publishState[item.id]" data-skill-publish @change="togglePublish(item, $event)" />
              <span>Publish to everyone</span>
            </label>
            <div class="item-actions">
              <button data-skill-history-toggle @click="toggleHistory(item)">History {{ historyOpenId === item.id ? '▾' : '▸' }}</button>
              <template v-if="item.mine">
                <button v-if="isAdmin" data-skill-share-toggle @click="toggleShare(item)">Sharing {{ shareOpenId === item.id ? '▾' : '▸' }}</button>
                <button data-skill-edit :disabled="saving" @click="openEdit(item)">Edit</button>
                <button class="danger" data-skill-delete @click="remove(item)">Delete</button>
              </template>
            </div>
          </div>
          <div v-if="historyOpenId === item.id" class="history" data-skill-history>
            <p v-if="historyError" class="err" data-skill-history-error>{{ historyError }}</p>
            <p v-else-if="!historyItems.length" class="muted">Loading history…</p>
            <div v-for="v in historyItems" :key="v.version" class="history-row" data-skill-history-row>
              <span class="mono">v{{ v.version }}</span>
              <span class="history-meta">
                {{ new Date(v.createdAt).toLocaleString() }} · {{ v.createdBy }}
                <template v-if="v.comment"> · {{ v.comment }}</template>
              </span>
              <span class="history-actions">
                <button data-skill-version-view @click="previewVersion(item, v.version)">
                  {{ historyPreview?.version === v.version ? 'Hide' : 'View' }}
                </button>
                <button
                  v-if="item.mine && v.version !== item.version"
                  data-skill-version-restore
                  :disabled="restoring"
                  @click="restoreVersion(item, v.version)">Restore</button>
              </span>
            </div>
            <pre v-if="historyPreview" class="preview mono" data-skill-version-preview>{{ historyPreview.content }}</pre>
          </div>
          <div v-if="isAdmin && item.mine && shareOpenId === item.id" data-skill-share-controls>
            <LibraryShareControls kind="skills" :item-id="item.id" />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pane-head { font-size: 22px; margin: 0 0 16px; }
.note { color: var(--muted); font-size: 12px; line-height: 1.5; margin: 0 0 16px; }
.row { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
.row.toolbar { justify-content: flex-start; margin-bottom: 16px; }
.search { flex: 1; max-width: 340px; }
.form-card { padding: 18px 20px; margin-bottom: 16px; }
.gate { margin-bottom: 12px; }
.form-card h4 { margin: 0 0 12px; font-size: 15px; }
.dim { color: var(--faint); font-weight: 400; }
.mono { font-family: var(--mono); font-size: 13px; }
.content { min-height: 180px; font-family: var(--mono); font-size: 12px; }
/* Side by side where there is room for two texts, otherwise one below the other. */
.compare { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); gap: 12px; }
.saved { min-width: 0; display: flex; flex-direction: column; gap: 6px; font-size: 12px; }
.saved .preview { flex: 1; margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.conflict { margin: 0 0 12px; padding: 10px 12px; border: 1px solid var(--warn); border-radius: var(--radius); font-size: 12px; line-height: 1.5; color: var(--text); }
.conflict p { margin: 0 0 8px; overflow-wrap: anywhere; }
.conflict-actions { display: flex; flex-wrap: wrap; gap: 8px; }
@media (pointer: coarse) { .form-card button { min-height: 44px; } }
.list { display: flex; flex-direction: column; gap: 10px; }
.item { padding: 14px 16px; }
.item-row { display: flex; align-items: center; gap: 12px; }
.item-info { flex: 1; min-width: 0; }
.item-name { font-weight: 600; color: var(--strong); }
.item-desc { color: var(--muted); font-size: 12px; margin-top: 3px; }
.item-actions { display: flex; gap: 8px; flex-shrink: 0; }
.pill.shared, .pill.version, .pill.project { border: 1px solid var(--border-3); color: var(--muted); font-family: var(--mono); font-weight: 400; margin-left: 8px; }
.file-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.pill.file { border: 1px solid var(--border-3); color: var(--muted); font-weight: 400; padding: 2px 8px; border-radius: 10px; }
.check { display: flex; align-items: center; gap: 7px; font-size: 12px; color: var(--muted); flex-shrink: 0; cursor: pointer; margin: 0; }
.check input { width: auto; }
.history { border-top: 1px solid var(--border-3); margin-top: 12px; padding-top: 10px; }
.history-row { display: flex; align-items: center; gap: 10px; padding: 4px 0; font-size: 12px; }
.history-meta { color: var(--muted); flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.history-actions { display: flex; gap: 6px; flex-shrink: 0; }
.preview { background: var(--well); border: 1px solid var(--border-3); border-radius: 6px; padding: 10px 12px; font-size: 11px; max-height: 260px; overflow: auto; white-space: pre-wrap; }
.muted { color: var(--muted); font-size: 12px; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
@media (max-width: 620px) { .item-row { flex-wrap: wrap; } }
</style>
