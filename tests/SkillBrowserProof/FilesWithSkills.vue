<script setup>
// Variant A puts a second tab over the session's files. Variant B only links from there to the page.
import { ref } from 'vue'
import SkillBrowser from './SkillBrowser.vue'
import { inSession, savedBySession } from './fixtures.js'
const variant = import.meta.env.VITE_SKILLS_VARIANT
const tab = ref(variant === 'a' && new URLSearchParams(location.search).get('state') !== 'files' ? 'skills' : 'files')
</script>
<template>
  <div class="with-skills">
    <div v-if="variant === 'a'" class="tabs" role="group" aria-label="Show">
      <button type="button" :class="{ on: tab === 'files' }" :aria-pressed="tab === 'files'" @click="tab = 'files'">Session files</button>
      <button type="button" :class="{ on: tab === 'skills' }" :aria-pressed="tab === 'skills'" @click="tab = 'skills'">Skills</button></div>
    <a v-else class="link" href="/skills?state=session" data-session-skills><span><strong>Skills in this session</strong><small>It can use {{ inSession.length }} and saved {{ savedBySession.length }} itself</small></span><span aria-hidden="true">›</span></a>
    <div class="under"><SkillBrowser v-if="tab === 'skills'" narrow /><slot v-else /></div>
  </div>
</template>
<style scoped>
.with-skills { display: grid; grid-template: auto minmax(0, 1fr) / minmax(0, 1fr); height: 100%; min-height: 0; } .under { min-height: 0; container-type: inline-size; }
.tabs { display: flex; gap: 6px; padding: 10px 10px 0; } .tabs button { min-height: 40px; border-color: transparent; border-radius: 999px; color: var(--muted); font-size: 15px; } .tabs button.on { background: var(--soft); color: var(--text); }
.link { display: flex; align-items: center; justify-content: space-between; min-height: 44px; margin: 10px 10px 0; padding: 8px 16px; border-radius: 12px; background: var(--soft); color: var(--text); font-size: 15px; } .link small { display: block; color: var(--muted); font-size: 13px; }
@media (pointer: coarse), (max-width: 760px) { .tabs button { min-height: 44px; } }
</style>
