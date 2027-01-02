<script setup>
// What the repository allows for Cursor and this session does not (docs/cursor-permissions.md). In the session's menu and
// without a sign: the session's own list decides, as the person set it.
import { computed } from 'vue'
import { notAllowedByRepository, setAsideFiles } from '../lib/repository-settings.js'

const props = defineProps({ session: { type: Object, required: true } })
const entries = computed(() => notAllowedByRepository(props.session))
const setAside = computed(() => setAsideFiles(props.session))
const howToAllow = computed(() => props.session.mode === 'Interactive' ? 'Cursor asks for the others in its terminal.'
  : props.session.mode === 'Scheduled' ? 'To allow one of these, enter it under “Built-in tools and patterns” when you create a routine.'
    : 'To allow one of these, add it under Edit session, “Built-in tools and patterns”.')
</script>

<template>
  <div v-if="entries.length || setAside.length" class="menu-info" data-repository-commands-note>
    <strong>Allowed by the repository, not by this session</strong>
    <b v-if="entries.length" class="entries">{{ entries.join('\n') }}</b>
    <span v-if="setAside.length">A changed file was renamed, because it allows commands for Cursor. To undo this for another agent: <b class="entries">{{ setAside.join('\n') }}</b></span>
    <span>For Cursor, only this session’s own list counts. {{ howToAllow }}</span>
  </div>
</template>

<style scoped>
.entries { max-height: 9em; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; font-family: var(--mono); font-weight: 500; }
</style>
