<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue'
import BrowserPane from './BrowserPane.vue'
const state = ref(null)
const opener = window.opener
function receive(event) {
  if (!opener || event.source !== opener || event.origin !== location.origin || event.data?.type !== 'browser-popout-state') return
  state.value = event.data
  // The window has no bar of its own to say it (#826). First, because a long name cuts the end off.
  document.title = `${event.data.canWrite ? '' : 'Read-only · '}${event.data.session.title || 'Session'} · Browser`
}
onMounted(() => {
  window.addEventListener('message', receive)
  opener?.postMessage({ type: 'browser-popout-ready' }, location.origin)
})
onBeforeUnmount(() => window.removeEventListener('message', receive))
</script>

<template>
  <main class="browser-popout">
    <!-- The picture and nothing around it (#826). Closing the window brings the browser back, and the
         session has a button for it. -->
    <BrowserPane v-if="state" :session="state.session" :can-write="state.canWrite" :shared-token="state.sharedToken" standalone />
    <p v-else>Open the browser from its session to use this window.</p>
  </main>
</template>

<style scoped>
.browser-popout { height: 100dvh; }
</style>
