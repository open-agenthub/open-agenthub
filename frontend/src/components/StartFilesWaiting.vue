<script setup>
import { computed, ref, watch } from 'vue'
import { useClock } from '../lib/clock.js'
import { sizeLabel, terminalSafeFile } from '../lib/attachments.js'

const props = defineProps({ session: Object, transfer: Object })
const emit = defineEmits(['deliver', 'delete', 'resume'])
const now = useClock()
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
const heading = ref(null)
const retry = ref(null)
const controls = ref(null)
let tracked
// A successful retry removes the focused control. Leave focus alone if the
// person moved elsewhere during the transfer.
watch(() => props.transfer?.busy, busy => {
  if (busy) tracked = controls.value?.contains(document.activeElement) && document.activeElement
  else if (tracked && !tracked.isConnected && document.activeElement === document.body)
    (retry.value || heading.value)?.focus()
}, { flush: 'post' })

function replace(event, index) {
  const file = event.target.files[0]
  event.target.value = ''
  if (file) emit('deliver', null, { index, file: terminalSafeFile(file) })
}
</script>

<template>
  <section class="page waiting">
    <article class="card" ref="controls">
      <h1>{{ session.title }}</h1>
      <h2 ref="heading" tabindex="-1" role="status">{{ confirming ? 'Preparing the files' : waiting.total === 1 ? 'Waiting for one file' : `Waiting for ${count} of ${waiting.total} files` }}</h2>
      <p>{{ time }} · The agent has not started yet. If the files do not arrive in time, the task ends without starting.</p>
      <p v-if="session.phase === 'Paused'">Resume to finish uploading. The countdown continues while paused.</p>
      <p v-if="session.failureReason" role="alert">{{ session.failureReason }}</p>
      <p v-if="!transfer">The owner can finish this upload.</p>
      <template v-else>
        <p v-if="transfer.unsaved">Keep this page open until all files arrive. This browser could not save a copy.</p>
        <p v-if="transfer.current">Uploading {{ transfer.current }}…</p>
        <p v-if="transfer.retryAt" role="status">Another upload of this file may still be running. We’ll check again automatically.</p>
        <p v-if="transfer.error" role="alert">{{ transfer.error }}</p>
        <p v-if="waiting.readFailed">The agent could not read a file. Retry or select the file again.</p>
        <div class="actions">
          <template v-if="running && !confirming">
            <button ref="retry" class="primary" :aria-disabled="transfer.busy" @click="!transfer.busy && emit('deliver', transfer.state?.readFailed ? 'retry' : null)">Retry</button>
            <button v-if="missing?.length" :aria-disabled="transfer.busy" @click="!transfer.busy && emit('deliver', 'without-missing')">{{ waiting.total === 1 ? 'Start without the file' : 'Start without the missing files' }}</button>
          </template>
          <button v-else-if="session.canResume" class="primary" @click="emit('resume')">Resume</button>
          <button @click="emit('delete')">Delete</button>
        </div>
        <template v-if="running && !confirming">
          <div class="file" v-for="file in missing" :key="file.index">
            <span>{{ file.spec.name }} ({{ sizeLabel(file.spec.size) }})</span>
            <button :aria-label="'Choose file for ' + file.spec.name" :aria-disabled="transfer.busy"
              @click="!transfer.busy && $event.currentTarget.nextElementSibling.click()">Choose file</button>
            <input hidden type="file" @change="replace($event, file.index)">
          </div>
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
[role="alert"] { color: var(--danger); }
.actions, .file { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.file { margin-top: 16px; justify-content: space-between; }
button[aria-disabled=true] { opacity: .6; cursor: wait; }
@media (max-width: 760px) {
  .waiting { padding: 12px; }
  button { width: 100%; min-height: 44px; }
}
</style>
