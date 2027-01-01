<script setup>
// The browser switch of a routine, for creating and editing one (docs/scheduled-browser.md). Off by default:
// nobody watches a run, and a page can try to instruct the agent.
import { computed, useId } from 'vue'
import { config } from '../auth.js'
const on = defineModel({ type: Boolean, required: true })
// updatesRuntime: saving this switch brings an outdated runtime up to date. ownImage: the hub does not do that.
const props = defineProps({ autoApprove: Boolean, updatesRuntime: Boolean, ownImage: Boolean, hasSites: Boolean })
const sites = defineModel('sites', { type: String, default: '' })
const saved = computed(() => props.hasSites)
const allowed = computed(() => !!config.scheduledBrowserEnabled)
const hint = useId()
const text = computed(() => !allowed.value
  ? 'Your administrator has switched the browser off for routines. This one can read pages that need no sign-in, but it cannot click, type or sign in.'
  : 'It works without you and starts signed out every time. If a site asks for a code or a captcha, the run cannot continue there. People who can open this routine see the pages.')
</script>
<template>
  <div class="routine-browser">
    <label><input v-model="on" type="checkbox" :disabled="!allowed && !on" :aria-describedby="hint" data-routine-browser-switch />
      <span>Let this routine use the browser</span></label>
    <small :id="hint" class="hint" data-routine-browser>{{ text }}</small>
    <small v-if="allowed && on && props.updatesRuntime" class="hint" role="status" data-routine-browser-update>Saving also updates this routine's runtime, from the next run on. The older one cannot use the browser in a routine.</small>
    <small v-if="allowed && on && props.ownImage" class="hint" role="status" data-routine-browser-image>This routine has a container image of its own, which is not updated for you. If it is built on an older runtime, the routine gets no browser.</small>
    <small v-if="allowed && on && !props.autoApprove" class="hint" role="status" data-routine-browser-approve>Auto approve is off, so the browser tools must be on the list of allowed tools. Otherwise they are denied.</small>
    <template v-if="on && allowed">
      <label :for="hint + '-sites'">Allow uploads without asking (optional)</label>
      <small class="hint">The agent can copy anything it can read to the run’s output folder. Listed sites can receive those files without asking you and pass them on immediately.</small>
      <textarea :id="hint + '-sites'" v-model="sites" :aria-describedby="hint + '-help'" data-routine-upload-sites
        rows="2" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://example.com"></textarea>
      <small :id="hint + '-help'" class="hint">One HTTPS website per line, up to 10. Only that host and port. Additions apply next run. Removing a website stops future uploads immediately.</small>
    </template>
    <small v-if="!on && saved" class="hint" role="status">Saving with the browser off clears all allowed upload websites.</small>
  </div>
</template>
<style scoped>
.routine-browser { margin-top: 14px; }
.routine-browser label { display: flex; gap: 8px; align-items: center; min-height: 24px; font-size: 14px; color: var(--text); }
.routine-browser input { flex: none; width: 22px; height: 22px; margin: 0; accent-color: var(--accent); }
/* The shared input style shows focus by its border, which a checkbox does not have. */
.routine-browser input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.hint { display: block; margin-top: 4px; color: var(--muted); }
@media (max-width: 720px) { .routine-browser label { min-height: 44px; } }
</style>
