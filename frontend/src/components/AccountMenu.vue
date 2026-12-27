<script setup>
// The person's own corner of the shell (#783): profile, usage, the guide, signing out and the
// version. They stood as separate rows in the sidebar, above the sessions a person opens it for.
import NavIcon from './NavIcon.vue'
import SessionMenu from './workspace/SessionMenu.vue'
import { auth, config } from '../api.js'
import { REPO_URL, versionLabel } from '../lib/docs.js'
import { initials } from '../lib/text.js'

defineProps({
  // On the collapsed rail only the initials fit.
  compact: { type: Boolean, default: false },
  page: { type: String, default: '' }
})
defineEmits(['profile', 'usage', 'guide'])
</script>
<template>
  <SessionMenu class="account" :class="{ compact }" placement="up-start" :label="`Account — ${auth.user}`" data-account-menu>
    <template #trigger><span class="avatar" aria-hidden="true">{{ initials(auth.user) }}</span><span v-if="!compact" class="name">{{ auth.user }}<small>Profile, usage &amp; cost</small></span><NavIcon v-if="!compact" class="chevron" name="up" /></template>
    <button type="button" class="item" data-menu-closes data-open-profile @click="$emit('profile')">Profile</button>
    <button type="button" class="item" :class="{ on: page === 'usage' }" data-menu-closes data-nav-usage @click="$emit('usage')">Usage &amp; cost</button>
    <button type="button" class="item" :class="{ on: page === 'guide' }" data-menu-closes data-nav-guide @click="$emit('guide')">Getting started</button>
    <button v-if="auth.enabled" type="button" class="item" data-menu-closes data-sign-out @click="auth.logout()">Sign out</button>
    <div class="version" data-app-version>Open AgentHub {{ versionLabel(config.version) }} · <a :href="config.repoUrl || REPO_URL" target="_blank" rel="noopener" data-repo-link>GitHub ↗</a></div>
  </SessionMenu>
</template>
<style scoped>
.account { flex: 1; min-width: 0; }
.account :deep(.menu-btn) { width: 100%; height: 44px; justify-content: flex-start; gap: 10px; padding: 0 8px; border: 0; border-radius: 10px; background: none; color: var(--text); font-size: 15px; font-weight: 500; }
.account :deep(.menu-btn:hover), .account :deep(.menu-btn[aria-expanded='true']) { background: var(--soft); color: var(--text); }
.account.compact { flex: none; }
.account.compact :deep(.menu-btn) { width: 40px; padding: 0; justify-content: center; }
.avatar { flex: none; display: grid; place-items: center; width: 34px; height: 34px; border-radius: 10px; background: var(--avatar); color: var(--text); font-size: 13px; font-weight: 700; }
.account :deep(.menu-btn:is(:hover, [aria-expanded='true']) .avatar) { background: var(--bg); }
.chevron { width: 14px; margin-left: auto; color: var(--muted); }
.name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; line-height: 1.25; text-align: left; }
.name small { display: block; overflow: hidden; text-overflow: ellipsis; color: var(--muted); font-size: 12px; font-weight: 400; }
.item { min-height: 36px; padding: 6px 12px; border: 0; background: none; color: var(--text); font-size: 14px; font-weight: 500; text-align: left; }
.item:is(:hover, :focus-visible) { background: var(--panel-2); }
.item.on { background: var(--soft); }
.version { padding: 8px 12px 6px; margin-top: 4px; border-top: 1px solid var(--border); color: var(--faint); font-size: 12px; white-space: nowrap; }
.version a { display: inline-block; padding-block: 5px; }
@media (pointer: coarse), (max-width: 760px) { .item, .version a { min-height: 44px; } .version a { display: inline-flex; align-items: center; } }
</style>
