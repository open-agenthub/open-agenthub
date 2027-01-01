<script setup>
import { ref } from 'vue'
import { api } from '../api.js'

defineProps({ sites: { type: Array, required: true } })
const emit = defineEmits(['removed'])
const busy = ref(false)
const error = ref('')
async function remove(site) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await api.removeUploadSite(site.id)
    emit('removed')
  } catch {
    error.value = 'Could not remove permission. Try again.'
  } finally { busy.value = false }
}
</script>

<template>
  <details class="sites" data-upload-sites>
    <summary>Uploads without asking · {{ sites.length === 1 ? sites[0].site : sites.length + ' websites' }}</summary>
    <p>Until this session restarts. Removing a website stops future uploads. Files already sent cannot be recalled.</p>
    <div v-for="site in sites" :key="site.id">
      <bdi dir="ltr">{{ site.site }}</bdi>
      <button type="button" :disabled="busy" :aria-label="'Remove ' + site.site" @click="remove(site)">Remove</button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
  </details>
</template>

<style scoped>
.sites { background: var(--panel-2); padding: 0 12px; font-size: 14px; max-height: 30vh; overflow-y: auto; overflow-wrap: anywhere; }
summary { cursor: pointer; align-content: center; }
p { margin: 4px 0; }
div { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 0; }
summary, button { min-height: 32px; }
@media (pointer: coarse), (max-width: 760px) { summary, button { min-height: 44px; } }
</style>
