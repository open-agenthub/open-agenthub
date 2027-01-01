<script setup>
// The redesign's line icons (#783), one stroke width and one size, so the shell does not mix
// text glyphs that every system font draws differently.
defineProps({ name: { type: String, required: true } })
const PATHS = {
  plus: 'M9 3v12M3 9h12',
  search: 'M7.5 12.5a5 5 0 1 0 0-10 5 5 0 0 0 0 10M11.2 11.2 15.5 15.5',
  inbox: 'M2.5 10.5 4.5 3.5h9l2 7v4h-13zM2.5 10.5h4l1 2h3l1-2h4',
  sessions: 'M3 4.5h12M3 9h12M3 13.5h8',
  routines: 'M9 5v4l2.5 2M15.5 9a6.5 6.5 0 1 1-2-4.7M15.5 2.5v3h-3',
  guide: 'M9 15.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13M7 7.200a2 2 0 1 1 2.900 1.800c-.6.3-.9.7-.9 1.200M9 12.600v.01',
  skills: 'M9 4.500C7.500 3.300 5.300 3 2.500 3v11c2.800 0 5 .3 6.500 1.500 1.500-1.200 3.700-1.500 6.500-1.500V3c-2.800 0-5 .3-6.500 1.500M9 4.500v11',
  usage: 'M3 15.5h12M4.5 12.5V9M9 12.5V3M13.5 12.5V6',
  settings: 'M2 5.5h7.5M13.5 5.5H16M2 12.5h2.5M8.5 12.5H16M11.5 7.3a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6M6.5 14.3a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6',
  collapse: 'M11 4 6 9l5 5',
  expand: 'm7 4 5 5-5 5',
  close: 'm4.5 4.5 9 9M13.5 4.5l-9 9',
  up: 'm5 11 4-4 4 4',
  menu: 'M3 5h12M3 9h12M3 13h12',
  chat: 'M3 3.5h12v8.500H8.500L5 15v-3H3z',
  browser: 'M3 3h12v12H3zM3 7h12',
  files: 'M4 2h6l4 4v10H4zM10 2v4h4',
  changes: 'M5 3v6M2 6h6M10 13h6M13 3 5 15',
  terminal: 'm3 5 4 4-4 4M9 13h6',
  warning: 'M9 2 17 16H1ZM9 7v3.5M9 13.5v.1',
  download: 'M9 2v9m-4-4 4 4 4-4M3 11v4h12v-4',
  pause: 'M6 4v10M12 4v10',
  play: 'M6 3.500v11l8-5.500z',
  // The arrow the sidebar's rows use. One leaving a box upwards read as "upload" (#826).
  share: 'M4.5 13.5 13 5M6.500 5H13v6.500'
}
</script>
<template>
  <svg class="nav-icon-svg" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
    aria-hidden="true" focusable="false"><path :d="PATHS[name]" /></svg>
</template>
<style scoped>
.nav-icon-svg { flex: none; }
</style>
