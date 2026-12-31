<script setup>
import { DESTINATION } from '../lib/speech/order.js'
import { speechSources } from '../lib/speech/sources.js'
import CommitTrailer from "./CommitTrailer.vue"
import { config } from '../auth.js'
import { inject, ref } from 'vue'
import { preferredUi, savePreferredUi, UI_OPTIONS } from '../lib/ui-preference.js'
import { saveThemePreference, themePreference, THEME_OPTIONS } from '../lib/theme.js'

// Provided by the app shell; absent where this pane is rendered on its own (tests).
const openGuide = inject('openGuide', null)
const selected = ref(preferredUi())
const saved = ref(false)
const error = ref('')
function save() {
  saved.value = false
  error.value = ''
  try { savePreferredUi(selected.value); saved.value = true }
  catch { error.value = 'Could not save the preference. Allow browser storage and try again.' }
}

// The theme applies the moment it is picked, without a Save step: the page itself is the preview.
const theme = ref(themePreference())
const themeError = ref('')
function chooseTheme() {
  themeError.value = ''
  try { saveThemePreference(theme.value) }
  catch { themeError.value = 'The theme is shown now but could not be saved. Allow browser storage to keep it.' }
}
</script>
<template>
  <div class="interface-settings">
    <h3>Interface</h3>
    <p>Choose the theme and the default view for your sessions and for New task. Saved in this browser.</p>
    <fieldset class="appearance">
      <legend>Theme</legend>
      <label v-for="option in THEME_OPTIONS" :key="option.key">
        <input v-model="theme" type="radio" name="theme" :value="option.key" @change="chooseTheme">
        <span><strong>{{ option.label }}</strong><small v-if="option.hint">{{ option.hint }}</small></span>
      </label>
      <p v-if="themeError" role="alert">{{ themeError }}</p>
    </fieldset>
    <form @submit.prevent="save">
      <fieldset>
        <legend>Preferred interface</legend>
        <label v-for="option in UI_OPTIONS" :key="option.key">
          <input v-model="selected" type="radio" name="preferred-ui" :value="option.key" @change="saved = false">
          <span><strong>{{ option.label }}</strong><small>{{ option.hint }}</small></span>
        </label>
      </fieldset>
      <button type="submit" class="primary">Save preference</button>
      <p v-if="saved" role="status">Preference saved.</p>
      <p v-if="error" role="alert">{{ error }}</p>
    </form>
    <h4>Workspace dictation</h4>
    <p v-if="config.dictationSources[0] === 'hub'">Recordings go through the hub to your administrator’s transcription service, which may be external.</p>
    <p v-else-if="config.dictationSources[0] === 'browser'">Browser speech recognition is enabled. Your browser’s speech service processes audio and may send it to the browser vendor.
      <template v-if="config.dictationSources.includes('hub')">If that does not work, recordings go through the hub to your administrator’s transcription service, which may be external.</template></p>
    <p v-if="config.dictationSources.length > 1" role="status" data-dictation-now>On this page your voice goes to <strong>{{ DESTINATION[speechSources[0]] }}</strong>{{ speechSources[0] === config.dictationSources[0] ? '' : ', because your browser’s speech service is missing or did not work' }}.</p>
    <p v-if="config.dictationSources.length">Conversation mode, next to the microphone in an empty message field, sends what you say after a short countdown and reads the agent’s answer aloud with a voice on this device.</p>
    <p v-if="!config.dictationSources.length">The microphone is hidden because your administrator has not enabled dictation on this hub.</p>
    <template v-if="openGuide">
      <h4>Getting started</h4>
      <p>The guide shows what agents can do for you, how to sign in to your AI account and how agents work together as a team.</p>
      <button type="button" data-open-guide @click="openGuide()">Show the getting-started guide</button>
    </template>
    <fieldset>
      <legend>Commits</legend>
      <CommitTrailer scope="personal" />
    </fieldset>
  </div>
</template>
<style scoped>
.interface-settings { max-width: 560px; padding: 26px 30px; }
h3 { font-size: 22px; margin: 0 0 16px; }
p { color: var(--muted-2); font-size: 13px; line-height: 1.6; }
fieldset { border: 1px solid var(--border-2); border-radius: var(--radius); margin: 20px 0; padding: 16px; }
legend { padding: 0 6px; font-size: 13px; }
label { display: flex; align-items: center; gap: 12px; padding: 12px 0; cursor: pointer; }
input[type=radio] { width: auto; margin: 0; flex: 0 0 auto; accent-color: var(--accent); }
small { display: block; margin-top: 4px; color: var(--muted-3); }
[role=alert] { color: var(--danger); }
</style>
