import { inject, provide, reactive, ref } from 'vue'

const key = Symbol('progress warning')

// The sidebar, settings and conversion card can act after the terminal has unmounted.
// Keep the last runtime report per session for the lifetime of this signed-in app.
function createWarnings() {
  const withheld = reactive(new Set())
  const dialog = ref(null)
  function confirm(id, action) {
    return !withheld.has(id) || dialog.value?.ask(action)
  }
  async function saveBefore(action, request) {
    try { return await request() }
    catch (error) {
      if (error.code !== 'save_confirmation_required' || !error.version) throw error
      if (await dialog.value?.ask(action, error.message)) return request(error.version)
      return null
    }
  }
  return { withheld, dialog, confirm, saveBefore }
}

export function provideProgressWarnings() {
  const warnings = createWarnings()
  provide(key, warnings)
  return warnings
}

export function useProgressWarnings() {
  return inject(key, createWarnings, true)
}
