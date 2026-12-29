<script setup>
// The MCP servers of one session, the same block when a session is created and when it is edited (#857).
import { mcpBadgeLabel } from '../lib/agent.js'

defineProps({ servers: { type: Array, default: () => [] } })
const selected = defineModel('selected', { type: Array, default: () => [] })
const url = defineModel('url', { type: String, default: '' })
const name = defineModel('name', { type: String, default: '' })
const saveToLibrary = defineModel('saveToLibrary', { type: Boolean, default: false })
const json = defineModel('json', { type: String, default: '' })
</script>
<template>
  <section class="mcp" aria-labelledby="mcp-section" data-mcp-section>
    <h2 id="mcp-section">MCP servers</h2>
    <p class="lead">Tools and data the agent can use besides its own.</p>
    <div v-if="servers.length" class="field" data-mcp-picker>
      <label>Saved MCP servers <span class="dim">— from your library</span></label>
      <label v-for="s in servers" :key="s.id" class="check">
        <input type="checkbox" :value="s.id" v-model="selected" data-mcp-option />
        <span>{{ s.name }} <span class="mcp-badge" :data-mcp-badge="s.id">{{ mcpBadgeLabel(s) }}</span></span>
      </label>
    </div>
    <div class="field" data-ephemeral-api>
      <label for="mcp-api-url">API URL <span class="dim">— OpenAPI/GraphQL for this session</span></label>
      <input id="mcp-api-url" v-model="url" data-ephemeral-url class="mono" placeholder="https://…/openapi.json" />
      <div class="ephemeral-row">
        <input v-model="name" data-ephemeral-name aria-label="Name of the API" placeholder="name" />
        <label class="check"><input type="checkbox" v-model="saveToLibrary" data-ephemeral-save /><span>Save to my library</span></label>
      </div>
    </div>
    <div class="field">
      <label for="mcp-json">Extra tools <span class="dim">— MCP servers the agent can use (.mcp.json), empty = none</span></label>
      <textarea id="mcp-json" data-mcp-config v-model="json" class="mono" placeholder='{ "mcpServers": { "docs": { "url": "https://mcp.example.com/sse" } } }'></textarea>
    </div>
  </section>
</template>

<style scoped>
.mcp { margin: 30px 0 20px; padding-top: 14px; border-top: 1px solid var(--border); }
.mcp h2 { margin: 0; color: var(--strong); font: 600 22px/1.4 var(--ui); letter-spacing: 0; }
.lead { margin: 4px 0 18px; color: var(--muted); }
.dim { color: var(--faint); font-weight: 400; }
.mono { font-family: var(--mono); font-size: 13px; }
.check { display: flex; align-items: center; gap: 10px; min-height: 24px; margin: 0 0 6px; font-size: 13px; color: var(--text); cursor: pointer; }
.check input { width: auto; }
.mcp-badge { display: inline-block; margin-left: 6px; padding: 1px 6px; border: 1px solid var(--border-2); border-radius: 4px; color: var(--muted-3); font-size: 11px; font-weight: 700; }
.ephemeral-row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 8px; }
.ephemeral-row .check { margin: 0; }
.ephemeral-row input[data-ephemeral-name] { width: 180px; max-width: 100%; }
@media (pointer: coarse), (max-width: 760px) { .check, input:not([type="checkbox"]) { min-height: 44px; } }
</style>
