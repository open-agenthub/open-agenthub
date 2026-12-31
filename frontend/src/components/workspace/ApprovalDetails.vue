<script setup>
import { computed } from 'vue'
import { visibleText } from '../../lib/visible-text.js'

// What an approval is about (#835), for the CLI's own permission dialog and for a request that
// waits at the hub: tool, the agent's description, the whole command, and why the person is asked.
const props = defineProps({ approval: Object, autoApprove: Boolean, readonly: Boolean })
// A box that scrolls does not look longer than it is.
const more = computed(() => props.approval.excerpt ? [] : props.approval.more || [])
const lines = computed(() => (props.approval.detail || '').replace(/\n+$/, '').split('\n').length)
const missing = computed(() => !props.approval.hidden ? 'with more' : `${props.approval.hidden} more ${props.approval.hidden === 1 ? 'line' : 'lines'}`)
// The runtime says when it left nothing out. One from an older image does not, and sent the main value only.
const unproven = computed(() => !props.approval.excerpt && !props.approval.complete && !props.approval.truncated)
const reason = computed(() => {
  const value = props.approval.reason
  if (value?.source !== 'hook') return value?.text || ''
  return `A hook in this session's agent settings asks for confirmation${value.text ? `: “${value.text}”` : '.'}`
    + (props.autoApprove ? ' Auto-approve does not answer for it.' : '')
})
</script>
<template>
  <div class="approval-details" data-approval-info>
    <p v-if="approval.tool || approval.description || lines > 10 || more.length" class="what"><strong v-if="approval.tool" data-approval-tool>{{ visibleText(approval.tool) }}</strong><span v-if="approval.description" data-approval-description>{{ visibleText(approval.description) }}</span><span v-if="lines > 10" class="note" data-approval-lines>{{ lines }} lines</span><!-- They can be below the edge of a box that scrolls. --><strong v-if="more.length" data-approval-more>{{ more.length }} {{ approval.detail ? 'more ' : '' }}{{ more.length === 1 ? 'value' : 'values' }} below</strong></p>
    <p v-if="approval.excerpt && approval.below && !readonly" class="check" data-approval-incomplete>In the agent terminal, only part of the request. Read all of it there (Ctrl+A) before you allow it.</p>
    <p v-else-if="approval.excerpt && approval.cut && !readonly" class="check" data-approval-incomplete>In the agent terminal, {{ missing }} above. Read all of it (Page Up) before you allow it.</p>
    <p v-else-if="approval.excerpt" class="note" data-approval-source>In the agent terminal{{ approval.below ? ', only part of the request' : approval.cut ? `, ${missing} above` : '' }}:</p>
    <p v-else-if="unproven" class="check" data-approval-partial>This may be only part of the request. After a restart, the session shows all of it.</p>
    <!-- Focusable, so a long command can be read to its end with the keyboard. -->
    <pre v-if="approval.detail || approval.excerpt" tabindex="0" role="group" :aria-label="approval.excerpt ? 'What the terminal shows' : 'Requested action'"
      data-approval-command>{{ visibleText(approval.detail || approval.excerpt) }}</pre>
    <!-- Each value in a box of its own: in one text, the command could imitate the values after it. -->
    <div v-for="(entry, index) in more" :key="index" class="value" data-approval-value>
      <p class="note">{{ visibleText(entry.name) || '(no name)' }}</p>
      <pre tabindex="0" role="group" :aria-label="visibleText(entry.name) || '(no name)'">{{ visibleText(entry.value) }}</pre>
    </div>
    <p v-if="approval.truncated" class="check">Shortened. The whole request is longer than this.</p>
    <p v-if="reason" class="reason" data-approval-reason>{{ visibleText(reason) }}</p>
  </div>
</template>
<style scoped>
.approval-details { min-height: 0; display: flex; flex-direction: column; gap: 6px; min-width: 0; margin-bottom: 8px; color: var(--text); }
p { flex: none; margin: 0; overflow-wrap: anywhere; line-height: 1.45; }
.what { display: flex; flex-wrap: wrap; gap: 2px 8px; }
/* Scrolls by itself, so the choices under it stay in view however long the command is. */
pre { flex: 0 1 auto; margin: 0; padding: 8px 10px; min-height: 58px; max-height: 24vh; overflow: auto; box-sizing: border-box; border: 1px solid var(--border); border-radius: 9px; background: var(--bg); color: var(--text); font-family: var(--mono); font-size: 12px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere;
  /* Letters written right to left stand in the order they are run, not in reading order. */
  direction: ltr; unicode-bidi: bidi-override; }
pre:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.value { flex: none; display: flex; flex-direction: column; gap: 2px; }
.value pre { min-height: 0; }
.note { color: var(--muted); }
.check { font-weight: 700; }
@media (max-width: 760px) {
  .approval-details { color: inherit; }
  pre { font-size: 13px; }
  .note { color: inherit; }
}
</style>
