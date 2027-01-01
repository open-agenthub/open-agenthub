<script setup>
// Where a secret with the delivery "browser" may be typed (docs/design/browser-secrets.md). Only its owner
// gets these fields; a collaborator confirms the one website asked for, in SecretRequestCard.
import { computed } from 'vue'
import { BROWSER_LIMIT, BROWSER_PROMISE, siteWarning } from '../lib/secrets.js'

// asked: the website an agent wants. allowed: what stored secrets of that name have so far.
const props = defineProps({ id: String, asked: String, allowed: Array, disabled: Boolean })
const sites = defineModel('sites', { type: String, default: '' })
const anyField = defineModel('anyField', { type: Boolean, default: false })
const warning = computed(() => props.asked ? siteWarning(props.asked, props.allowed || []) : '')
</script>

<template>
  <div class="browser-sites" data-browser-sites>
    <label :for="`${id}-sites`">Websites, one per line</label>
    <textarea :id="`${id}-sites`" v-model="sites" rows="2" wrap="off" :disabled="disabled" placeholder="https://example.com" inputmode="url"
      autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" :aria-describedby="`${id}-sites-hint`" data-secret-sites></textarea>
    <p v-if="warning" class="warning" role="note" data-secret-site-warning>{{ warning }}</p>
    <p :id="`${id}-sites-hint`" class="hint">Each address counts exactly: other subdomains are other websites. Only https. {{ BROWSER_PROMISE }} {{ BROWSER_LIMIT }}</p>
    <label class="any"><input v-model="anyField" type="checkbox" :disabled="disabled" data-secret-any-field />
      <span>Also type it into normal text fields, for example a user name. Pages show what is in them.</span></label>
  </div>
</template>

<style scoped>
.browser-sites { min-width: 0; margin-bottom: 12px; }
textarea { display: block; box-sizing: border-box; width: 100%; min-height: 58px; margin-top: 6px; font-family: var(--mono); font-variant-ligatures: none; font-size: 13px; line-height: 1.5; }
.hint { margin: 6px 0 0; color: var(--muted-2); font-size: 13px; line-height: 1.5; }
.warning { margin: 6px 0 0; color: var(--warn); font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.any { display: flex; align-items: center; gap: 8px; min-height: 32px; margin: 6px 0 0; font-weight: 400; cursor: pointer; }
.any input { flex: none; width: 18px; min-height: 18px; height: 18px; margin: 0; }
@media (pointer: coarse), (max-width: 760px) {
  textarea { min-height: 66px; font-size: 16px; }
  .any { min-height: 44px; }
}
</style>
