<script setup>
import { nextTick, ref, useId, watch } from 'vue'
import { auth } from '../auth.js'

const props = defineProps({ connected: Boolean, scheduled: Boolean, note: { type: String, default: '' } })
const id = useId()
const body = ref(null)
const key = auth.user && auth.user !== '–' ? 'agenthub.developerSettings.' + auth.user : null
const open = ref(false)
let chosen = false
try {
  const saved = key && localStorage.getItem(key)
  chosen = saved === 'open' || saved === 'closed'
  open.value = saved === 'open'
} catch { /* Storage can be disabled. The toggle still works for this dialog. */ }

// A late provider response must not undo a choice made while the picker was loading.
watch(() => props.connected, connected => {
  if (!chosen) open.value = connected
}, { immediate: true })

function toggle() {
  chosen = true
  open.value = !open.value
  try { if (key) localStorage.setItem(key, open.value ? 'open' : 'closed') } catch { /* session only */ }
}

// The API returns validation messages as text. Match specific fields before broader categories.
const targets = [
  [/repository URL|repositories/i, '.manual input'],
  [/branch name/i, '.manual .branch'],
  [/git (?:token|PAT)/i, '[data-git-pat-picker] :is(input, select)'],
  [/cpu limit/i, '[data-resource="cpuLimit"]'],
  [/memory limit/i, '[data-resource="memoryLimit"]'],
  [/\bcpu\b/i, '[data-resource="cpu"]'],
  [/\bmemory\b/i, '[data-resource="memory"]'],
  [/allowedCommands|command|shell rule/i, '[data-policy="allowedCommands"]'],
  [/allowedMcpTools|MCP tool/i, '[data-policy="allowedMcpTools"]'],
  [/allowedTools|tool pattern/i, '[data-policy="allowedTools"]'],
  [/ephemeral.*name|API name/i, '[data-ephemeral-name]'],
  [/specUrl|API URL|OpenAPI|GraphQL|ephemeral/i, '[data-ephemeral-url]'],
  [/mcp/i, '[data-mcp-config]'],
  [/image/i, '[data-image]'],
  [/repository|clone URL|git/i, '.manual input'],
  [/run.?as.?root/i, '[data-root]']
]

async function reveal(message) {
  const selector = targets.find(([pattern]) => pattern.test(message))?.[1]
  const field = selector && body.value?.querySelector(selector)
  if (!field) return
  // Correcting one error should not change the default for the next dialog.
  open.value = true
  await nextTick()
  field.focus()
  field.scrollIntoView?.({ block: 'center' })
}
defineExpose({ reveal })
</script>

<template>
  <section class="developer" data-developer>
    <h4>
      <button class="card" type="button" data-advanced :aria-expanded="open" :aria-controls="id" @click="toggle">
        <span>Developer settings
          <small>{{ note || (scheduled ? 'Runtime image updates' : 'Repositories, tools and resources') }}</small>
        </span>
        <span aria-hidden="true">{{ open ? '−' : '+' }}</span>
      </button>
    </h4>
    <div v-show="open" :id="id" ref="body">
      <slot />
    </div>
  </section>
</template>

<style scoped>
h4 { margin: 0 0 16px; }
small { display: block; color: var(--muted-2); font-weight: 400; }
button { text-align: left; width: 100%; display: flex; justify-content: space-between; align-items: center; padding: 14px 20px; font: inherit; color: var(--text); }
button:hover { background: var(--hover); }
button:focus-visible { outline: 2px solid var(--accent); }
.developer :deep(.chip .x) { min-width: 24px; min-height: 24px; }
.developer :deep(.manual input) { min-width: 0; }
@media (max-width: 760px) {
  .developer :deep(.manual) { flex-wrap: wrap; }
  .developer :deep(.manual input:first-child) { flex-basis: 100%; }
  .developer :deep(:is(button, select, input:not([type=checkbox]), label.check, label.result)) { min-height: 44px; }
  .developer :deep(:is(button, .chip .x)) { min-width: 44px; min-height: 44px; }
}
</style>
