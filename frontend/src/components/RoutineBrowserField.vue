<script setup>
// The browser switch of a routine, for creating and editing one (docs/scheduled-browser.md). Off by default:
// nobody watches a run, and a page can try to instruct the agent.
import { computed, useId } from 'vue'
import { config } from '../auth.js'
const on = defineModel({ type: Boolean, required: true })
// updatesRuntime: saving this switch brings an outdated runtime up to date. ownImage: the hub does not do that.
const props = defineProps({ autoApprove: Boolean, updatesRuntime: Boolean, ownImage: Boolean, agent: String })
// The Cursor runtime has no browser tools yet, and the hub refuses the switch for it.
const cursor = computed(() => props.agent === 'Cursor')
const allowed = computed(() => !!config.scheduledBrowserEnabled && !cursor.value)
const hint = useId()
const text = computed(() => cursor.value ? 'Not available for Cursor yet.' : !allowed.value
  ? 'Your administrator has switched the browser off for routines. This one can read pages that need no sign-in, but it cannot click, type or sign in.'
  : 'It works without you and starts signed out every time. If a site asks for a code or a captcha, the run cannot continue there. People who can open this routine see the pages.')
</script>
<template>
  <div class="routine-browser">
    <label><input v-model="on" type="checkbox" :disabled="!allowed && !on" :aria-describedby="hint" data-routine-browser-switch />
      <span>Let this routine use the browser</span></label>
    <small :id="hint" class="hint" data-routine-browser>{{ text }}</small>
    <small v-if="allowed && on && props.updatesRuntime" class="hint" role="status" data-routine-browser-update>Saving also updates this routine's runtime, from the next run on. The older one does not tell the agent that nobody is watching.</small>
    <small v-if="allowed && on && props.ownImage" class="hint" role="status" data-routine-browser-image>This routine has a container image of its own, which is not updated for you. If it is built on an older runtime, the agent does not know that nobody is watching.</small>
    <small v-if="allowed && on && !props.autoApprove" class="hint" role="status" data-routine-browser-approve>Auto approve is off, so the browser tools must be on the list of allowed tools. Otherwise they are denied.</small>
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
