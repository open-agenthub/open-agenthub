<script setup>
import ActionDialog from './ActionDialog.vue'
import { ref, onMounted } from 'vue'
import { api } from '../api.js'
import { connectGitProvider } from '../lib/git-sign-in.js'
import { docsUrl } from '../lib/docs.js'

const actionDialog = ref(null)
const emit = defineEmits(['close'])
const props = defineProps({ embedded: { type: Boolean, default: false } })
const providers = ref([])
const error = ref('')
const loading = ref(true)

async function load() {
  loading.value = true
  try { providers.value = await api.gitProviders() }
  catch (e) { error.value = String(e.message || e) }
  finally { loading.value = false }
}

async function connect(p) {
  try { await connectGitProvider(p, actionDialog.value) } catch (e) { error.value = String(e.message || e) }
}

function disconnect(p) {
  actionDialog.value.open({ title: `Disconnect ${p.displayName}?`, action: 'Disconnect', focusAfter: `[data-git-provider="${CSS.escape(p.id)}"] button.primary`, cancel: 'Keep', danger: true,
    run: async () => {
      error.value = ''
      await api.gitDisconnect(p.id); await load()
    } })
}

onMounted(() => {
  load()
  // Clean up the ?git=connected|error marker left by the OAuth callback redirect.
  const q = new URLSearchParams(location.search)
  if (q.has('git')) { error.value = q.get('git') === 'error' ? 'Connecting the account failed.' : ''; history.replaceState(null, '', '/settings/account') }
})
</script>

<template>
  <div :class="embedded ? 'embed' : 'overlay'" @click.self="embedded || $emit('close')">
    <ActionDialog ref="actionDialog" />
    <div :class="embedded ? 'embed-inner' : 'modal'">
      <h3>Account · Git connections</h3>
      <p class="note">
        Connect a GitHub, GitLab or Forgejo account so sessions can list, clone and push your projects — no personal access token needed. Tokens are stored server-side and never shown.
        <a :href="docsUrl('git')" target="_blank" rel="noopener">Setting this up ↗</a>
      </p>

      <p v-if="loading" class="muted">Loading…</p>
      <p v-else-if="!providers.length" class="muted">No Git providers are configured on this instance.</p>

      <div v-for="p in providers" :key="p.id" class="prov" :data-git-provider="p.id">
        <div class="info">
          <div class="name">{{ p.displayName }} <span class="type">{{ p.type }}</span></div>
          <div v-if="p.needsSignIn" class="status expired" :data-git-needs-sign-in="p.id">
            sign-in no longer accepted by {{ p.displayName }} — sessions get no token until you sign in again
          </div>
          <div v-else class="status" :class="{ on: p.connected }">
            {{ p.connected ? (p.username ? `connected as ${p.username}` : 'connected') : 'not connected' }}
          </div>
        </div>
        <button v-if="p.needsSignIn" class="primary" @click="connect(p)">Sign in again</button>
        <button v-if="p.connected" class="danger" @click="disconnect(p)">Disconnect</button>
        <button v-else class="primary" @click="connect(p)">Connect</button>
      </div>

      <p v-if="error" class="err">{{ error }}</p>
      <div v-if="!embedded" class="row"><button @click="$emit('close')">Close</button></div>
    </div>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: var(--overlay); display: flex; align-items: flex-start; justify-content: center; padding: 24px; overflow-y: auto; z-index: 50; }
.modal { width: 480px; max-width: 100%; background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 22px; }
.modal h3 { margin: 0 0 6px; }
.note { color: var(--muted); font-size: 12px; line-height: 1.5; margin: 0 0 16px; }
.muted { color: var(--muted); font-size: 13px; }
.prov { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-top: 1px solid var(--border); }
.info { flex: 1; min-width: 0; }
.name { font-weight: 600; font-size: 14px; }
.type { font-family: var(--mono); font-size: 10px; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 1px 7px; margin-left: 6px; }
.status { font-size: 12px; color: var(--muted); margin-top: 2px; }
.status.on { color: var(--ok); }
.status.expired { color: var(--danger); }
.row { display: flex; justify-content: flex-end; gap: 10px; margin-top: 16px; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
</style>
