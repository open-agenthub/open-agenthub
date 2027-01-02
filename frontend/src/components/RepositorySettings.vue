<script setup>
// The one choice about a repository's own agent settings, the same words wherever it is made.
const model = defineModel({ type: Boolean, required: true })
defineProps({
  several: { type: Boolean, default: false },
  // OpenCode runs plugins in its own process, where the approvals are asked for as well.
  agent: { type: String, default: '' },
  // For an edit: a running session keeps what it started with.
  note: { type: String, default: '' }
})
</script>

<template>
  <label class="check repository-settings">
    <input v-model="model" type="checkbox" data-repository-settings />
    <span><b>Use {{ several ? 'the repositories’' : 'the repository’s' }} agent settings</b> — {{ several ? 'Their' : 'Its' }} own MCP servers, hooks, plugins
      and skills start with the session; AGENTS.md and CLAUDE.md are always read.{{ agent === 'OpenCode' ? ' In OpenCode, plugins can also answer approvals.' : '' }}{{ note && " " + note }}</span>
  </label>
</template>

<style scoped>
label.repository-settings { display: flex; align-items: flex-start; gap: 10px; min-height: var(--composer-hit); margin: 12px 0; cursor: pointer; }
.repository-settings input { flex: none; width: auto; }
.repository-settings span { min-width: 0; color: var(--text); }
</style>
