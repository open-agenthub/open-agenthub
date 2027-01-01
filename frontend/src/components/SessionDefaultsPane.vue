<script setup>
import CommitTrailer from "./CommitTrailer.vue"
import { onMounted, ref } from 'vue'
import { api } from '../api.js'

const settings = ref(null)
const busy = ref(false)
const error = ref('')
async function update(value, save = api.setSessionDefaults) {
  busy.value = true
  error.value = ''
  try {
    settings.value = await (value === undefined ? api.sessionDefaults() : save(value))
  } catch (e) {
    error.value = e.message
    // A new object, so that the list shows again what is stored and not what was refused.
    settings.value &&= { ...settings.value }
  }
  finally { busy.value = false }
}
onMounted(() => update())
</script>

<template>
  <section>
    <h2>Session defaults</h2>
    <p>With auto-approve on, new sessions run tools without asking, including as root.
      Owners can change this for each session. Existing sessions keep their setting.</p>
    <template v-if="settings">
      <label>Auto-approve
        <select :value="settings.overridden ? String(settings.autoApprove) : 'chart'" :disabled="busy"
          @change="update($event.target.value === 'chart' ? null : $event.target.value === 'true')">
          <option value="chart">Use chart default ({{ settings.chartDefault ? 'on' : 'off' }})</option>
          <option value="true">On</option>
          <option value="false">Off</option>
        </select>
      </label>
      <p role="status">{{ busy ? 'Saving…' : settings.autoApprove ? 'Auto-approve on' : 'Auto-approve off' }}</p>
      <h3>A repository’s own agent settings</h3>
      <p>MCP servers, hooks, plugins and skills that a repository brings. Anybody can choose for their own session, and that is
        remembered for the repository. Without a choice this applies to new sessions, routines and webhooks. Existing ones keep their setting.</p>
      <label>Without a choice
        <select :value="settings.repositorySettings" :disabled="busy" data-repository-settings-default
          @change="update($event.target.value, api.setRepositorySettingsDefault)">
          <option value="AsToday">On for connected accounts</option>
          <option value="OffUnlessChosen">Off unless chosen</option>
        </select>
      </label>
      <p role="status">{{ busy ? 'Saving…' : settings.repositorySettings === 'OffUnlessChosen'
        ? 'Left out everywhere, also for sessions started over the API.'
        : 'Used for repositories of a connected account and for sessions started over the API. Left out for other addresses and for webhooks.' }}</p>
    </template>
    <h3>Commits</h3>
    <CommitTrailer scope="instance" />
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
@media (pointer: coarse) { select { min-height: 44px; } }
</style>
