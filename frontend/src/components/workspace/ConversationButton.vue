<script setup>
import ComposerIconButton from './ComposerIconButton.vue'
// `reason`: why the mode is not offered here. The button stays, because a missing one explains nothing;
// aria-disabled, so that a tap or a screen reader still reaches the reason.
defineProps({ reason: { type: String, default: '' } })
defineEmits(['start', 'refused'])
</script>
<template>
  <ComposerIconButton class="conversation-start" data-conversation-start :aria-disabled="reason ? 'true' : undefined"
    :aria-label="reason ? `Conversation mode: ${reason}` : 'Start conversation mode'"
    :title="reason || 'Conversation mode: talk to the agent and hear its answers'"
    @click="reason ? $emit('refused', reason) : $emit('start')">
    <path d="M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4" />
  </ComposerIconButton>
</template>
<style scoped>
.conversation-start[aria-disabled="true"] { opacity: .5; }
</style>
