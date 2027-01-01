<script setup>
import { ref } from 'vue'
import ComposerIconButton from './ComposerIconButton.vue'

defineProps({ disabled: Boolean })
const emit = defineEmits(['files'])
const input = ref(null)
</script>

<template>
  <input ref="input" class="file-input" hidden type="file" multiple
    @change="emit('files', Array.from($event.target.files)); $event.target.value = ''">
  <ComposerIconButton class="attach" data-composer-attach aria-label="Attach files" title="Attach files — or paste an image"
    :disabled="disabled" @click="input.click()" />
</template>
