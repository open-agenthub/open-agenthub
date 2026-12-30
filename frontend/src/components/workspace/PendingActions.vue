<script setup>
defineProps({ entry: { type: Object, required: true } })
defineEmits(['send'])
</script>

<template>
<p v-if="entry.sendNow || entry.interruptSend || entry.note" class="pending-actions">
  <button v-if="entry.sendNow" type="button" :disabled="entry.busy" data-pending-send-now
    title="Deliver it into the agent's running prompt now, as a priority message"
    @click="$emit('send', { interrupt: false })">Send now</button>
  <button v-if="entry.interruptSend" type="button" :disabled="entry.busy" data-pending-interrupt
    :title="entry.kind === 'sent' ? 'Stop the agent\'s turn; it then takes this message at once' : 'Stop the agent\'s turn and deliver this message now'"
    @click="$emit('send', { interrupt: true })">Interrupt and send</button>
  <span v-if="entry.note" class="pending-note" role="status">{{ entry.note }}</span>
</p>
</template>

<style scoped>
.pending-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 8px 0 0; }
.pending-actions button { min-height: 32px; padding: 0 12px; border-radius: 10px; font-size: 14px; }
.pending-note { color: var(--muted); font-size: 14px; }
@media (pointer: coarse), (max-width: 600px) { .pending-actions button { min-height: var(--composer-hit); } }
</style>
