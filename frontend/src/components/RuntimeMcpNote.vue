<script setup>
defineProps({ problems: { type: Array, required: true } })

const reasons = {
  name: 'Use only letters, numbers, underscores and hyphens in the server name.',
  shape: 'Check the entry and the types of its fields.',
  fields: 'This agent does not support one or more fields.',
  both: 'Choose either a command or a URL.',
  transport: 'This agent does not support that connection type.',
  empty: 'A required value is empty.',
  variable: 'Check the variable name.',
  header: 'A header name is invalid or repeated.',
  token: 'Use Bearer ${NAME} in Authorization and set NAME as a session variable.',
  url: 'Use an HTTP or HTTPS URL without embedded credentials.',
  input: 'It needs a value from “inputs”, which an editor would ask for. Enter the value itself, or name a session variable.'
}
</script>

<template>
  <div class="menu-info" data-runtime-mcp>
    <strong>MCP servers at startup</strong>
    <span v-for="({ name, reason, as, other }, index) in problems" :key="index">
      <b>{{ name }}</b>
      <template v-if="reason === 'approval'"> — Automatic approvals ignored. Session approval settings apply.</template>
      <template v-else-if="reason === 'beside'"> — Not used. Only the servers under mcpServers are taken from the configuration.</template>
      <template v-else-if="reason === 'renamed'"> — Called <b>{{ as }}</b> in this session, because <b>{{ other }}</b> has the same name there.</template>
      <template v-else> — Skipped. {{ reasons[reason] || 'This agent could not read the entry.' }}</template>
    </span>
  </div>
</template>
