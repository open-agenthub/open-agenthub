<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { terminalSafeFile } from '../lib/attachments.js'

const props = defineProps({ session: Object, transfer: Object })
const emit = defineEmits(['deliver', 'delete', 'resume', 'navigation'])
const now = ref(Date.now())
const timer = setInterval(() => { now.value = Date.now() }, 1000)
onBeforeUnmount(() => clearInterval(timer))
const waiting = computed(() => props.session.waitingForFiles)
const missing = computed(() => props.transfer?.state?.files.map((slot, index) => ({ ...slot, index }))
  .filter(slot => !slot.id || slot.id === props.transfer.state.failedId))
const count = computed(() => missing.value?.length ?? waiting.value.missing)
const running = computed(() => props.session.phase === 'Running')
const confirming = computed(() => !waiting.value.readFailed && (waiting.value.confirming || props.transfer?.state?.confirmed))
const time = computed(() => {
  const left = Date.parse(waiting.value.deadline) - now.value
  if (left > 0) return Math.ceil(left / 60000) + ' min left'
  const extra = Math.ceil(left / 60000) + 30
  return extra > 0 ? 'Uploads already in progress have up to ' + extra + ' min left' : 'Upload time ended'
})
function replace(event, index) {
  const file = event.target.files[0]
  event.target.value = ''
  if (file) emit('deliver', null, { index, file: terminalSafeFile(file) })
}
</script>

<template>
  <section class="page waiting answer-controls">
    <article class="card">
      <button class="navigation" @click="emit('navigation')">Sessions</button>
      <h1>{{ session.title }}</h1>
      <h2 role="status">{{ confirming ? 'Preparing the files' : waiting.total === 1 ? 'Waiting for one file' : `Waiting for ${count} of ${waiting.total} files` }}</h2>
      <p>{{ time }} · The agent has not started yet.</p>
      <p v-if="session.phase === 'Paused'">Resume to finish uploading. The countdown continues while paused.</p>
      <p v-if="session.failureReason" role="alert">{{ session.failureReason }}</p>
      <p v-if="!transfer">The owner can finish this upload.</p>
      <template v-else>
        <p v-if="transfer.unsaved">Keep this page open until all files arrive. This browser could not save a copy.</p>
        <p v-if="transfer.current">Uploading {{ transfer.current }}…</p>
        <p v-if="transfer.error" role="alert">{{ transfer.error }}</p>
        <p v-if="waiting.readFailed">The agent could not read a file. Retry or select the file again.</p>
        <template v-if="running && !confirming">
          <button class="primary" :disabled="transfer.busy" @click="emit('deliver', transfer.state?.readFailed ? 'retry' : null)">Retry</button>
          <button v-if="missing?.length" :disabled="transfer.busy" @click="emit('deliver', 'without-missing')">Start without the missing files</button>
        </template>
        <button v-else-if="session.canResume" class="primary" @click="emit('resume')">Resume</button>
        <button @click="emit('delete')">Delete</button>
        <template v-if="running && !confirming">
          <label v-for="file in missing" :key="file.index">
            {{ file.spec.name }} ({{ file.spec.size }} bytes)
            <input type="file" :disabled="transfer.busy" @change="replace($event, file.index)">
          </label>
        </template>
      </template>
    </article>
  </section>
</template>

<style scoped>
.waiting { flex-direction: column; overflow: auto; padding: 24px; }
article { width: min(100%, 640px); margin: 0 auto; padding: 16px; overflow-wrap: anywhere; }
h1 { font-size: 16px; color: var(--muted); }
h2 { font-size: 22px; color: var(--strong); }
button { margin-right: 8px; }
[role="alert"] { color: var(--danger); }
.navigation { display: none; }
@media (max-width: 760px) {
  .navigation { display: block; }
  button { width: 100%; }
}
label { margin-top: 12px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; overflow-wrap: anywhere; }
input { max-width: 100%; }
button, input { min-height: var(--composer-hit); margin-bottom: 8px; }
</style>
