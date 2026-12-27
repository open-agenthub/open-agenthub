<script setup>
// Everything an agent may use, from one place (#783). This first version is the way in to the panes
// that hold each kind; their state moves onto this page in the Connections phase.
import { computed } from 'vue'
import { config } from '../api.js'

defineEmits(['open'])
const groups = computed(() => [
  { title: 'Agents', text: 'Who does the work. Use a subscription or an API key.', links: [{ tab: 'credentials', label: 'Agent sign-ins and keys' }] },
  { title: 'Code', text: 'Where agents clone and push.', links: [
    ...(config.gitEnabled ? [{ tab: 'account', label: 'Connected Git accounts' }] : []),
    { tab: 'credentials', label: 'Access tokens and SSH key' }] },
  { title: 'Tools', text: 'What agents can reach besides code.', links: [{ tab: 'mcp', label: 'MCP servers' }] },
  { title: 'Messages', text: 'Where agents reach you when they have a question.', links: [{ tab: 'notifications', label: 'Notifications and chat apps' }] }
])
</script>
<template>
  <div class="connections" data-connections>
    <header><h2>Connections</h2><p>Everything your agents may use, in one place. This page does not show a stored key again.</p></header>
    <div class="groups">
      <section v-for="group in groups" :key="group.title">
        <h3>{{ group.title }}</h3>
        <p>{{ group.text }}</p>
        <div v-for="link in group.links" :key="link.label" class="line">
          <span>{{ link.label }}</span>
          <button type="button" class="soft" :aria-label="`Manage: ${link.label}`" :data-connection-open="link.tab" @click="$emit('open', link.tab)">Manage</button>
        </div>
      </section>
    </div>
  </div>
</template>
<style scoped>
.connections { flex: 1; min-width: 0; overflow-y: auto; padding: 44px clamp(18px, 4vw, 56px) 48px; }
header { margin-bottom: 32px; }
h2 { margin: 0; font-size: clamp(30px, 3.4vw, 44px); line-height: 1.05; }
header p { max-width: 600px; margin: 10px 0 0; color: var(--muted); font-size: 17px; }
.groups { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(400px, 100%), 1fr)); gap: 36px 48px; }
h3 { margin: 0; font-size: 22px; }
section p { margin: 4px 0 12px; color: var(--muted); }
.line { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 12px 0; border-top: 1px solid var(--border); font-weight: 600; }
.soft { min-height: 40px; border: 0; background: var(--panel-2); color: var(--text); font-size: 15px; }
.soft:hover { background: var(--soft); }
@media (pointer: coarse), (max-width: 760px) { .soft { min-height: 44px; } }
</style>
