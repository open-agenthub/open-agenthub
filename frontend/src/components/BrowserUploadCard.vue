<script setup>
import { ref } from 'vue'
import { api } from '../api.js'
import { fileSize } from '../lib/files.js'
import { visibleText } from '../lib/visible-text.js'

const props = defineProps({ request: { type: Object, required: true } })
const emit = defineEmits(['done'])
const busy = ref(false)
const error = ref('')
async function answer(allow, site = false) {
  if (busy.value) return
  busy.value = true
  try {
    if (site) await api.allowUploadSite(props.request.id)
    else await api.decideBrowserUpload(props.request.id, allow)
    emit('done')
  } catch {
    error.value = 'Could not confirm your choice. Check whether the request is still open.'
  } finally { busy.value = false }
}
</script>

<template>
  <section class="upload" aria-label="Browser upload" data-upload-card>
    <strong>{{ request.items.length === 1 ? 'Send this file to the website?' : 'Send these files to the website?' }}</strong>
    <ul tabindex="0" aria-label="Files to send">
      <li v-for="(file, index) in request.items" :key="index">
        <bdi>{{ visibleText(file.name) }}</bdi> · {{ fileSize(file.size) }} · {{ file.fileId ? 'Files' : 'Workspace' }}
      </li>
    </ul>
    <div>Website <strong><bdi dir="ltr">{{ request.site }}</bdi></strong></div>
    <div v-if="request.label">Field text from the page: “<bdi>{{ visibleText(request.label) }}</bdi>”</div>
    <div>The page can pass files on immediately. AgentHub does not check their contents.</div>
    <div v-if="request.canAllowSite">If you allow this website, later files go there without asking until this session restarts. Collaborators can ask the agent to send files too.</div>
    <div class="actions">
      <button type="button" class="primary" :disabled="busy" @click="answer(true)">{{ request.canAllowSite ? 'Only this time' : request.items.length === 1 ? 'Send file' : 'Send files' }}</button>
      <button v-if="request.canAllowSite" type="button" :disabled="busy" @click="answer(true, true)">This website for this session</button>
      <button type="button" :disabled="busy" @click="answer(false)">Decline</button>
    </div>
    <div v-if="error" role="alert">{{ error }}</div>
  </section>
</template>

<style scoped>
.upload { background: var(--panel-2); color: var(--text); padding: 12px; font-size: 14px; overflow-wrap: anywhere; }
ul { max-height: 5em; overflow-y: auto; margin: 4px 0; padding-left: 18px; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
button { min-height: 36px; }
@media (pointer: coarse), (max-width: 760px) { button { min-height: 44px; } }
</style>
