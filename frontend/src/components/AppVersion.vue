<script setup>
// The installed version and the project's repository. At the foot of the sidebar (#876), and in the account's
// menu while the sidebar is hidden.
import { config } from '../api.js'
import { REPO_URL, versionLabel } from '../lib/docs.js'
</script>
<template>
  <div class="app-version" data-app-version><span class="product">Open AgentHub </span><span class="number" :title="versionLabel(config.version)">{{ versionLabel(config.version) }}</span> · <a :href="config.repoUrl || REPO_URL" target="_blank" rel="noopener" data-repo-link>GitHub ↗</a></div>
</template>
<style scoped>
.app-version { display: flex; align-items: center; min-width: 0; color: var(--muted); font-size: 12px; white-space: pre; }
/* A long pre-release or branch name takes the product's name first: number and link are what it is for. */
.product, .number { overflow: hidden; text-overflow: ellipsis; }
.product { flex: 0 1 auto; } .number { flex: none; max-width: calc(100% - 72px); user-select: text; }
a { flex: none; display: inline-flex; align-items: center; min-height: 24px; }
@media (pointer: coarse), (max-width: 760px) { a { min-width: 44px; min-height: 44px; } }
</style>
