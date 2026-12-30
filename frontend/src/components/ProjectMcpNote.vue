<script setup>
// The project's MCP servers a session goes without, behind its ⚠ indicator.
import { computed } from 'vue'
import { MCP_CUT_OFF, isLastKnownName, mcpProblemText } from '../lib/project-mcp.js'

const props = defineProps({ problems: { type: Array, required: true }, routine: { type: Boolean, default: false } })
const withdrawn = computed(() => props.problems.some(problem => isLastKnownName(problem.reason)))
</script>

<template>
  <div class="menu-info" data-project-mcp-problems>
    <strong>MCP server{{ problems.length === 1 ? '' : 's' }} missing</strong>
    <span v-for="(problem, index) in problems" :key="`${problem.name}${index}`">{{ mcpProblemText(problem) }}</span>
    <!-- Checked now, not at the start: a server deleted since then is still in a session that runs. -->
    <small v-if="routine">This is how it stands now. The next runs go without it as soon as the hub has updated the routine; if that fails,
      it keeps trying, and runs until then still get the previous servers.</small>
    <small v-else>This is how it stands now.<template v-if="!withdrawn"> A session that is already running keeps the servers it started with.</template></small>
    <small v-if="withdrawn" data-mcp-cut-off>{{ MCP_CUT_OFF }}</small>
  </div>
</template>
