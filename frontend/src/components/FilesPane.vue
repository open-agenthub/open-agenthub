<script setup>
import FileDeletionLines from './FileDeletionLines.vue'
import { computed, inject, nextTick, ref, watch, onBeforeUnmount } from 'vue'
import { fileIcon, fileSize, hasTime, saveBlob, savedExact, savedShort } from '../lib/files.js'
import { createAttachmentQueue } from '../lib/attachments.js'
import { api, getSessionFileContent, getSharedSessionFileContent } from '../api.js'
import FilePreview from './FilePreview.vue'
import ChatAttachments from './ChatAttachments.vue'

const props = defineProps({
  usage: Object,
  sessionId: { type: String, required: true },
  files: { type: Array, default: () => [] },
  selectedId: { type: String, default: null },
  capabilities: { type: Object, default: () => ({}) },
  canWrite: { type: Boolean, default: false },
  sharedToken: { type: String, default: null },
  presented: { type: Boolean, default: false },
  presentedId: { type: String, default: null },
  inProject: { type: Boolean, default: false }
})
const emit = defineEmits(['select', 'dismiss', 'uploaded', 'deleted'])
// The list only grows, and an agent that presents files fills it quickly (#826). Every word has to be
// in the name, in any order, so "report march" finds 2026-march-report.pdf.
const query = ref('')
const search = ref(null)
const words = computed(() => query.value.toLowerCase().split(/\s+/).filter(Boolean))
const shown = computed(() => props.files.filter(file => words.value.every(word => file.name.toLowerCase().includes(word))))
// Without the word while searching: "2 of 7 files" and Upload do not fit side by side on a 150 px list.
const count = computed(() => words.value.length ? `${shown.value.length} of ${props.files.length}` : props.usage?.count >= props.usage?.limit * 0.8 ? `${props.usage.count} of ${props.usage.limit} files` : `${props.files.length} ${props.files.length === 1 ? 'file' : 'files'}`)
function clearSearch() { query.value = ''; search.value?.focus() }
watch(() => props.sessionId, () => { query.value = '' })

// One line about the session's skills, leading to their page. Nothing while it loads, when it fails, and in a
// view opened by a share link, where nobody is signed in to read skills.
const openSkills = inject('openSkills', null)
const skills = ref(null)
watch(() => props.sessionId, async id => {
  skills.value = null
  if (!openSkills || props.sharedToken) return
  try {
    const { session } = await api.browseSkills({ session: id, limit: 1 })
    if (id === props.sessionId) skills.value = session
  } catch { /* An older hub, or a session that is gone. */ }
}, { immediate: true })

// In a narrow pane the list and the preview take turns at the full width (#826); side by side the list
// had 146 px of a phone. Opening Files shows the list although a file is selected already. A file the
// agent presents is what the person should look at, so that one opens.
const reading = ref(false)
const backButton = ref(null)
const rail = ref(null)
watch(() => props.presented && props.selectedId, id => { if (id) reading.value = true }, { immediate: true })
async function read(file) {
  emit('select', file.id)
  reading.value = true
  // The row just left the screen in a narrow pane, and the focus with it. Side by side it stays.
  await nextTick()
  if (backButton.value?.getClientRects().length) backButton.value.focus()
}
async function backToList() {
  reading.value = false
  await nextTick()
  // The agent can present a file the search does not match: its row is not there to take the focus.
  ;(rail.value?.querySelector('.file-select.active') || search.value)?.focus()
}

const selected = computed(() => props.files.find(file => file.id === props.selectedId) || null)
// Deleted, dismissed or another session: the next file selected for the wide layout must not open here.
watch(selected, file => { if (!file) reading.value = false })
// Side by side the open file stays while the list is searched, and then looks like a hit.
const outsideSearch = computed(() => Boolean(selected.value && words.value.length && !shown.value.includes(selected.value)))

// Uploading is the same reserve/upload/complete flow the chat pane uses; the difference
// is that nothing is attached to a turn afterwards — the file simply joins the session.
const canUpload = computed(() => props.canWrite && !props.sharedToken)
const dragging = ref(false)
const fileInput = ref(null)
const uploadVersion = ref(0)
let queue = makeQueue()
const uploadItems = computed(() => {
  void uploadVersion.value
  return queue.items.slice()
})

function makeQueue() {
  return createAttachmentQueue({
    sessionId: props.sessionId,
    api,
    onChange: items => {
      uploadVersion.value += 1
      // Show the file as soon as it lands rather than waiting for the next poll.
      if (items.some(item => item.state === 'ready')) emit('uploaded')
    }
  })
}

function addFiles(files) {
  if (!canUpload.value || !files?.length) return
  // Once uploaded, a file moves from the upload rows into the list; a search would swallow it there.
  query.value = ''
  queue.add(files)
}

function pick(event) {
  addFiles(event.target.files)
  event.target.value = ''
}

function drop(event) {
  dragging.value = false
  addFiles(event.dataTransfer?.files)
}

// A finished upload belongs to the session, so keep the rows only until they are listed.
function clearFinished() {
  queue.clearReady()
  uploadVersion.value += 1
}

// Hand the row over to the listing as soon as the file appears there, so the same file is never
// shown twice and the queue stops holding a reference to something it no longer owns.
watch(() => props.files, listed => {
  for (const item of queue.items.slice()) {
    if (item.state === 'ready' && listed.some(file => file.id === item.id)) queue.release(item.key)
  }
})

watch(() => props.sessionId, () => {
  void queue.cancelAll()
  queue = makeQueue()
  uploadVersion.value += 1
})
onBeforeUnmount(() => { void queue.cancelAll() })

// Deleting is asked for in the row itself rather than with confirm(): a native dialog blocks the
// whole tab, the session's live updates included, and an embedding frame can refuse it outright,
// in which case confirm() answers false and the button silently does nothing.
const canDelete = computed(() => props.canWrite && !props.sharedToken)
const confirmingId = ref(null)
const deletingId = ref(null)
const deleteError = ref('')
// A converted Office preview belongs to its document and the backend refuses to delete it alone;
// offering the button would only lead to that refusal.
const previewIds = computed(() => new Set(props.files.map(file => file.previewFileId).filter(Boolean)))

function deletable(file) {
  return canDelete.value && file.state === 'Ready' && !previewIds.value.has(file.id)
}

const selecting = ref(false)
const chosen = ref(new Set())
const batchFiles = computed(() => props.files.filter(f => chosen.value.has(f.id) && deletable(f)))
const reviewing = ref(false)
const removing = ref(false)
const batchError = ref('')
const selectButton = ref(null)
const reviewButton = ref(null)
const cancelButton = ref(null)
const keepButton = ref(null)
let operation
function resetSelection() {
  operation = null
  selecting.value = reviewing.value = removing.value = false
  chosen.value.clear()
  batchError.value = ''
}
watch([() => props.sessionId, canDelete], resetSelection)
onBeforeUnmount(resetSelection)
watch(batchFiles, files => { if (!files.length && !removing.value) reviewing.value = false })

function escapeSelection(event) {
  if (!selecting.value) return
  event.stopPropagation()
  if (!removing.value) return reviewing.value ? review(false) : toggleSelection()
}

async function toggleSelection() {
  if (removing.value) return
  if (selecting.value) resetSelection()
  else { keep(); selecting.value = true }
  await nextTick()
  if (selecting.value) cancelButton.value?.focus()
  else (selectButton.value || search.value)?.focus()
}

async function review(value) {
  reviewing.value = value
  await nextTick()
  if (value) keepButton.value?.focus()
  else reviewButton.value?.focus()
}

const selectableShown = computed(() => shown.value.filter(deletable))
const allShownChosen = computed(() => selectableShown.value.length > 0 &&
  selectableShown.value.every(file => chosen.value.has(file.id)))

function toggleShown() {
  const clear = allShownChosen.value
  for (const file of selectableShown.value) {
    if (clear) chosen.value.delete(file.id)
    else chosen.value.add(file.id)
  }
}

function toggleFile(file) {
  if (!selecting.value) return read(file)
  if (chosen.value.has(file.id)) chosen.value.delete(file.id)
  else chosen.value.add(file.id)
}

async function removeSelected() {
  if (removing.value || !reviewing.value) return
  const run = operation = {}
  removing.value = true
  const removed = []
  const failed = []
  // Reuse the single-file permission check. Never expand a confirmed selection on refresh.
  for (const file of batchFiles.value) {
    if (operation !== run) return
    try {
      await api.deleteSessionFile(props.sessionId, file.id)
    } catch (error) {
      if (error?.status !== 404) { failed.push(file.id); continue }
    }
    removed.push(file.id)
  }
  if (operation !== run) return
  if (removed.length) emit('deleted', removed)
  removing.value = false
  if (!failed.length) return toggleSelection()
  chosen.value = new Set(failed)
  batchError.value = 'Some files could not be deleted. They remain selected.'
  await review(false)
}

function askDelete(file) {
  deleteError.value = ''
  confirmingId.value = file.id
}

function keep() {
  confirmingId.value = null
}

const DELETE_COPY = Object.freeze({
  file_is_preview: 'is the preview of a document. Delete the document instead.',
  file_upload_pending: 'is still uploading.',
})

async function confirmDelete(file) {
  if (deletingId.value) return
  deletingId.value = file.id
  deleteError.value = ''
  try {
    await api.deleteSessionFile(props.sessionId, file.id)
    confirmingId.value = null
    emit('deleted', file.id)
  } catch (error) {
    // A file someone else deleted first is gone either way, which is what was asked for.
    if (error?.status === 404) {
      confirmingId.value = null
      emit('deleted', file.id)
    } else if (error?.status === 403) {
      deleteError.value = `You cannot delete files in this session.`
    } else {
      deleteError.value = `${file.name} ${DELETE_COPY[error?.code] || 'could not be deleted.'}`
    }
  } finally {
    deletingId.value = null
  }
}

watch(() => props.sessionId, () => { confirmingId.value = null; deleteError.value = ''; downloadError.value = '' })

const downloading = ref(new Set())
const downloadError = ref('')

// Always the file's own id, fetched whole: the preview next door may be holding the first 1 MiB
// of a text file or the PDF rendered from an Office document, and neither is the file. Reading is
// all this needs, so a viewer of a shared session gets it through the same token the listing and
// the preview already use.
async function download(file) {
  if (downloading.value.has(file.id)) return
  downloading.value = new Set(downloading.value).add(file.id)
  downloadError.value = ''
  try {
    const blob = props.sharedToken
      ? await getSharedSessionFileContent(props.sharedToken, file.id)
      : await getSessionFileContent(props.sessionId, file.id)
    saveBlob(blob, file.name)
  } catch {
    downloadError.value = `${file.name} could not be downloaded.`
  } finally {
    const rest = new Set(downloading.value)
    rest.delete(file.id)
    downloading.value = rest
  }
}
</script>

<template>
  <section class="files-pane" data-files-pane
    :class="{ dropping: dragging && canUpload, reading, noticed: downloadError }"
    @dragover.prevent="dragging = canUpload"
    @dragleave="dragging = false"
    @drop.prevent="drop">
    <!-- Above both halves: in a narrow pane only one of them shows, and a download starts in either. -->
    <p v-if="downloadError" class="download-error" role="alert" data-files-download-error>
      <span>{{ downloadError }}</span>
      <button type="button" aria-label="Close" data-files-download-error-close @click="downloadError = ''">×</button>
    </p>
    <aside @keydown.esc="escapeSelection" ref="rail" class="file-rail">
      <header>
        <template v-if="selecting">
          <div v-if="reviewing" class="batch-review" role="group" aria-label="Confirm deletion">
            <p>Delete {{ batchFiles.length }} {{ batchFiles.length === 1 ? 'file' : 'files' }} for everyone? This cannot be undone.</p>
            <ul tabindex="0"><li v-for="file in batchFiles" :key="file.id">{{ file.name }}</li></ul>
            <p v-if="batchFiles.some(f => f.id === presentedId)">The presentation closes.</p>
            <p v-if="batchFiles.some(f => f.previewFileId)">PDF previews are deleted too.</p>
            <p v-if="inProject">Other sessions in this project lose access. Existing copies stay.</p>
            <span class="confirm-actions">
              <button ref="keepButton" class="ghost" type="button" :disabled="removing" @click="review(false)">Keep</button>
              <button class="danger" type="button" data-confirm-selected :disabled="removing" @click="removeSelected">{{ removing ? 'Deleting…' : 'Delete' }}</button>
            </span>
          </div>
          <template v-else>
            <button ref="cancelButton" type="button" class="upload-btn" @click="toggleSelection">Cancel</button>
            <button ref="reviewButton" type="button" class="upload-btn" data-delete-selected :disabled="!batchFiles.length"
              @click="review(true)">Delete ({{ batchFiles.length }})</button>
            <button type="button" class="upload-btn" data-select-shown :disabled="!selectableShown.length"
              @click="toggleShown">{{ allShownChosen ? 'Clear shown' : 'Select all shown' }}</button>
            <span v-if="batchError" role="alert" class="delete-error">{{ batchError }}</span>
          </template>
        </template>
        <template v-else>
          <strong role="status" data-files-count>{{ count }}</strong>
          <button v-if="canDelete && files.filter(deletable).length > 1" ref="selectButton" type="button"
            class="upload-btn" data-select-files :disabled="!!deletingId" @click="toggleSelection">Select</button>
          <button v-if="canUpload" type="button" class="upload-btn" data-files-upload
            title="Upload files to this session" @click="fileInput?.click()">Upload</button>
        </template>
        <div v-if="!reviewing && (files.length || query)" class="file-search">
          <input ref="search" v-model="query" type="text" enterkeyhint="search" autocomplete="off" autocapitalize="none" spellcheck="false"
            aria-label="Search files" placeholder="Search files" data-files-search @keydown.esc="query && ($event.stopPropagation(), clearSearch())" />
          <button v-if="query" type="button" aria-label="Clear search" data-files-search-clear @click="clearSearch">×</button>
        </div>
      </header>
      <FileDeletionLines />
      <input v-if="canUpload" ref="fileInput" type="file" multiple class="file-input"
        data-files-input @change="pick" />
      <div v-if="!files.length && !uploadItems.length" class="empty">
        Images and documents created by the agent appear here.<template v-if="canUpload"> Drop files anywhere in this pane to add your own.</template>
      </div>
      <div v-if="uploadItems.length" class="uploads" data-files-uploads>
        <!-- dismiss, not remove: here the × cancels an upload in flight, but a finished one is
             already a session file and this list offers no other way to delete anything. -->
        <ChatAttachments :items="uploadItems" :retry="queue.retry" :remove="queue.dismiss" />
        <button type="button" class="clear-done" data-files-clear @click="clearFinished">Clear finished</button>
      </div>
      <p v-if="files.length && !shown.length" class="empty" data-files-none>No file name contains “{{ query.trim() }}”.</p>
      <!-- Two sibling buttons, not one inside the other: a nested button is invalid markup and
           a click on the download would select the row as well. -->
      <div v-for="file in shown" :key="file.id" class="file-row" :class="{ active: file.id === selectedId }">
        <button type="button" class="file-select" :class="{ active: file.id === selectedId }" :data-file="file.id"
          :aria-current="!selecting && file.id === selectedId || undefined" :aria-pressed="selecting ? chosen.has(file.id) : undefined"
          :disabled="selecting && (!deletable(file) || reviewing)" @click="toggleFile(file)">
          <span class="file-icon">{{ selecting && deletable(file) ? (chosen.has(file.id) ? '✓' : '□') : fileIcon(file) }}</span>
          <span class="file-name"><strong>{{ file.name }}</strong><small class="file-facts"><!--
            The exact time is a tooltip for a mouse and takes the place of the short one for the keyboard. Touch has
            neither: a tap opens the file, and the line above its preview says it.
            --><time v-if="hasTime(file)" :datetime="file.savedAt" :title="`Saved ${savedExact(file.savedAt)}`" data-file-saved><span class="visually-hidden">Saved {{ savedExact(file.savedAt) }}</span><span class="short" aria-hidden="true">{{ savedShort(file.savedAt) }}</span><span class="exact" aria-hidden="true">{{ savedExact(file.savedAt) }}</span></time><span class="file-size">{{ fileSize(file.size) }}</span></small></span>
        </button>
        <span v-if="!selecting" class="row-actions">
          <button v-if="file.state !== 'Expired'" type="button" class="file-download" :data-file-download="file.id"
            :disabled="downloading.has(file.id)" :title="`Download ${file.name}`"
            :aria-label="`Download ${file.name}`" @click="download(file)">↓</button>
          <button v-if="deletable(file)" type="button" class="file-delete" :data-file-delete="file.id"
            :disabled="deletingId === file.id" :aria-expanded="confirmingId === file.id"
            :title="`Delete ${file.name}`" :aria-label="`Delete ${file.name}`" @click="askDelete(file)">×</button>
        </span>
        <div v-if="confirmingId === file.id" class="delete-confirm" role="group"
          :aria-label="`Delete ${file.name}?`" data-file-delete-confirm @keydown.esc="keep">
          <p><strong>Delete {{ file.name }}?</strong> It is removed for everyone with access to this session.</p>
          <p v-if="file.id === presentedId" data-file-delete-presented>It is being presented and the presentation closes.</p>
          <p v-if="file.previewFileId" data-file-delete-preview>Its PDF preview is deleted with it.</p>
          <p v-if="inProject" data-file-delete-project>Other sessions in this project stop seeing it. Copies they already fetched stay.</p>
          <p v-if="deleteError" class="delete-error" role="alert" data-file-delete-error>{{ deleteError }}</p>
          <span class="confirm-actions">
            <button type="button" class="ghost" data-file-delete-keep @click="keep">Keep</button>
            <button type="button" class="danger" data-file-delete-confirm-button :disabled="deletingId === file.id"
              @click="confirmDelete(file)">{{ deletingId === file.id ? 'Deleting…' : 'Delete' }}</button>
          </span>
        </div>
      </div>
      <button v-if="skills" type="button" class="session-skills" data-session-skills @click="openSkills(sessionId)">{{ skills.usable }} {{ skills.usable === 1 ? 'skill' : 'skills' }}, {{ skills.saved }} saved here <span aria-hidden="true">›</span></button>
    </aside>
    <div class="file-main">
      <header class="file-toolbar">
        <button ref="backButton" type="button" class="to-list" aria-label="All files" data-files-back @click="backToList"><span aria-hidden="true">‹</span></button>
        <span class="toolbar-title" :title="selected?.name">{{ selected?.name || 'Preview' }}</span>
        <small v-if="hasTime(selected)" class="saved" data-files-saved>Saved <time :datetime="selected.savedAt">{{ savedExact(selected.savedAt) }}</time></small>
        <small v-if="outsideSearch" class="outside" data-files-outside>Outside search results</small>
        <span class="toolbar-actions">
          <button v-if="selected && selected.state !== 'Expired'" type="button" data-files-download
            :disabled="downloading.has(selected.id)" @click="download(selected)">
            <!-- Both words hold their place, or the row would move under the finger. -->
            <span :class="{ off: downloading.has(selected.id) }">Download</span><span :class="{ off: !downloading.has(selected.id) }">Downloading…</span></button>
          <button v-if="presented && canWrite" type="button" data-files-dismiss @click="$emit('dismiss')">Dismiss for everyone</button>
        </span>
      </header>
      <FilePreview :session-id="sessionId" :file="selected" :capabilities="capabilities" :shared-token="sharedToken" />
    </div>
  </section>
</template>

<style scoped>
.files-pane { display: grid; grid-template-columns: minmax(150px, 40%) minmax(0, 1fr); gap: 10px; box-sizing: border-box; padding: 10px; height: 100%; min-height: 0; color: var(--pane-text); background: var(--panel-2); }
.files-pane.dropping { outline: 2px dashed var(--accent); outline-offset: -6px; }
.files-pane.noticed { grid-template-rows: auto minmax(0, 1fr); }
.file-input { display: none; }
.upload-btn { margin-left: auto; min-height: 40px; padding: 0 10px; border: 0; border-radius: 10px; background: none; color: var(--accent); font-size: 15px; font-weight: 600; }
.upload-btn:hover { background: var(--soft); }
.uploads { padding: 8px 10px; border-bottom: 1px solid var(--pane-line); }
.uploads :deep(button) { min-width: 28px; min-height: 28px; }
.clear-done { min-height: 24px; margin-top: 6px; padding: 2px 8px; border: none; background: none; color: var(--pane-muted); font-size: 11px; }
.clear-done:hover { color: var(--accent); }
.file-rail { min-width: 0; overflow-y: auto; }

/* At the foot, so that the files do not move when it arrives. */
.session-skills { position: sticky; bottom: 0; width: 100%; min-height: 36px; margin-top: 6px; padding: 4px 10px; border: 0; border-radius: 0; background: var(--panel-2); color: var(--pane-muted); font-size: 13px; font-weight: 500; text-align: left; }
.session-skills:hover { background: var(--panel-2); color: var(--accent); }
.batch-review { width: 100%; font-size: 14px; overflow-wrap: anywhere; }
.batch-review ul { max-height: 15vh; overflow: auto; padding-left: 1.5em; }
.file-select[aria-pressed] .file-icon { font: inherit; }
.file-select[aria-pressed=true] { background: var(--soft); }
.upload-btn:disabled { opacity: .5; }
.file-rail > header { position: sticky; top: 0; z-index: 1; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; min-height: 44px; padding: 0 0 6px 10px; background: var(--panel-2); font-size: 16px; }
.file-search { position: relative; flex: 1 1 100%; margin: 4px 0 2px -10px; }
.file-search input { width: 100%; min-height: 40px; box-sizing: border-box; padding: 8px 40px 8px 12px; background: var(--input); font-size: 14px; }
.file-search button { position: absolute; inset: 0 0 0 auto; width: 40px; padding: 0; border: 0; background: none; color: var(--pane-muted); font-size: 18px; }
.file-search button:hover { color: var(--pane-text); }
/* Below 16 px iOS zooms the page into the field and leaves it there. */
@media (pointer: coarse), (max-width: 760px) { .file-search input { min-height: 44px; font-size: 16px; } .file-search button { width: 44px; } }
.empty { overflow-wrap: anywhere; }
.file-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; margin-bottom: 2px; border-radius: 10px; color: var(--pane-text); }
.file-row:hover { background: var(--pane-hover); }
.file-select { min-width: 0; display: grid; grid-template-columns: 32px minmax(0, 1fr); gap: 8px; align-items: center; min-height: 46px; padding: 6px 2px 6px 10px; border: 0; border-radius: 0; color: inherit; background: transparent; text-align: left; }
.file-download, .file-delete { min-width: 28px; min-height: 28px; }
.file-download { margin-right: 6px; padding: 4px 8px; border: 1px solid transparent; border-radius: 6px; color: var(--pane-muted); background: transparent; font-size: 12px; }
.file-download:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.file-download:disabled { opacity: .45; }
.row-actions { display: flex; align-items: center; }
.file-delete { margin-right: 6px; padding: 4px 8px; border: 1px solid transparent; border-radius: 6px; color: var(--pane-muted); background: transparent; font-size: 12px; }
.file-delete:hover:not(:disabled), .file-delete[aria-expanded="true"] { border-color: var(--danger); color: var(--danger); }
.file-delete:disabled { opacity: .45; }
.delete-confirm { grid-column: 1 / -1; display: flex; flex-direction: column; gap: 4px; margin: 0 8px 8px; padding: 8px 10px; border: 1px solid var(--danger); border-radius: 7px; background: var(--danger-surface); font-size: 11px; line-height: 1.45; }
.delete-confirm p { margin: 0; color: var(--pane-text-2); }
.delete-confirm strong { color: var(--pane-strong); overflow-wrap: anywhere; }
.delete-error { color: var(--danger) !important; }
.confirm-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 4px; }
.confirm-actions button { min-height: 28px; padding: 3px 10px; border-radius: 6px; font-size: 11px; }
.confirm-actions .ghost { border: 1px solid var(--pane-line); color: var(--pane-text); background: none; }
.confirm-actions .danger { border: 1px solid var(--danger); color: var(--on-danger); background: var(--danger); }
.confirm-actions .danger:disabled { opacity: .6; }
.file-row.active { color: var(--pane-strong); background: var(--soft); }
.file-icon { display: grid; place-items: center; width: 30px; height: 30px; border: 1px solid var(--pane-line-2); border-radius: 6px; color: var(--accent); font: 700 8px var(--mono); }
.file-name { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.file-name strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; font-weight: 500; }
.file-name small { color: var(--pane-muted); font-size: 12px; }
/* Beside the preview there is not always room for both, and then the size goes: it adds no height, so on a second line
   it lies below the box, which cuts it off. The time is never cut; if it does not fit alone, it wraps. */
.file-facts { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0 8px; min-height: 1.3em; overflow: hidden; line-height: 1.3; }
.file-facts time { min-width: 0; }
.file-size { height: 0; white-space: nowrap; }
.file-facts .exact { display: none; }
/* Inside the row: the list scrolls, and cuts off what is drawn outside its left and upper edge. */
.file-select:focus-visible { outline-offset: -2px; border-radius: 10px; }
.file-select:focus-visible .short { display: none; }
.file-select:focus-visible .exact { display: inline; }
.visually-hidden { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.empty { padding: 10px; color: var(--pane-muted); font-size: 14px; line-height: 1.5; }
.file-main { min-width: 0; min-height: 0; display: grid; grid-template-rows: auto minmax(0, 1fr); grid-template-columns: minmax(0, 1fr); overflow: hidden; border-radius: 12px; background: var(--pane-bg); }
/* The name keeps room for itself; what does not fit beside it goes to a second row. */
.file-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-height: 56px; box-sizing: border-box; padding: 8px 8px 8px 16px; border-bottom: 1px solid var(--pane-line); color: var(--pane-text); font-size: 15px; font-weight: 600; }
.toolbar-title { flex: 1 1 100px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.download-error { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 0; padding: 4px 4px 4px 12px; border-radius: 10px; background: var(--danger-surface); color: var(--danger); font-size: 14px; overflow-wrap: anywhere; }
.download-error button { flex: none; min-width: 32px; min-height: 32px; padding: 0; border: 0; background: none; color: inherit; font-size: 20px; line-height: 1; }
.saved { order: 1; flex: 1 1 100%; color: var(--pane-muted); font-size: 12px; font-weight: 400; }
.outside { flex: none; color: var(--pane-muted); font-size: 12px; font-weight: 400; }
.toolbar-actions { flex: none; display: flex; align-items: center; gap: 5px; margin-left: auto; }
.file-toolbar button { min-height: 40px; padding: 0 14px; border: 0; border-radius: 10px; color: var(--pane-text); background: none; font-size: 15px; font-weight: 600; }
.file-toolbar button:hover { background: var(--soft); }
.file-toolbar button[data-files-download] { color: var(--on-accent); background: var(--accent); }
.file-toolbar button[data-files-download] { display: grid; align-items: center; justify-items: center; }
.file-toolbar button[data-files-download] span { grid-area: 1 / 1; }
.file-toolbar button[data-files-download] .off { visibility: hidden; }
.file-toolbar .to-list { display: none; }
/* By the pane's width, not the window's: beside the chat the pane can be this narrow too. */
@container (max-width: 520px) {
  .files-pane { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }
  .files-pane.noticed { grid-template-rows: auto minmax(0, 1fr); }
  .files-pane:not(.reading) .file-main, .files-pane.reading .file-rail { display: none; }
  .file-toolbar { padding-left: 4px; }
  .file-toolbar .toolbar-title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; white-space: normal; overflow-wrap: anywhere; }
  .outside { display: none; }
  .saved { padding: 0 12px; }
  .file-toolbar .to-list { display: block; flex: none; width: 44px; min-height: 44px; padding: 0; font-size: 26px; line-height: 1; }
  .file-download, .file-delete { width: 44px; min-height: 44px; margin: 0; padding: 0; font-size: 16px; }
  .file-name strong { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; white-space: normal; overflow-wrap: anywhere; }
}
/* One size for everything a finger presses here, the upload rows (ChatAttachments) included. */
@media (pointer: coarse), (max-width: 760px) {
  .files-pane button, .uploads :deep(button) { min-width: 44px; min-height: 44px; }
  .file-toolbar button, .confirm-actions button, .clear-done { font-size: 14px; }
}
</style>
