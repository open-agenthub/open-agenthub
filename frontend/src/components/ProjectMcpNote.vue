<script setup>
// The project's MCP servers a session goes without, behind its ⚠ indicator.
import { mcpProblemText } from '../lib/project-mcp.js'

defineProps({ problems: { type: Array, required: true } })
</script>

<template>
  <div class="menu-info" data-project-mcp-problems>
    <strong>Project MCP server{{ problems.length === 1 ? '' : 's' }} missing</strong>
    <span v-for="problem in problems" :key="problem.name">{{ mcpProblemText(problem) }}</span>
    <!-- Checked now, not at the start: a server deleted since then is still in a session that runs. -->
    <small>This is how it stands now. A session that is already running keeps the servers it started with.</small>
  </div>
</template>
