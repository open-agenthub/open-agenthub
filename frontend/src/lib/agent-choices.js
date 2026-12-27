import { computed, ref } from 'vue'
import { api } from '../api.js'
import { filterAgentOptions } from './agent.js'

// Older servers use an empty list for unrestricted access and may not have
// the endpoint. A runtime-aware server returns the effective list, which can
// be empty even for a session whose original agent used to be available.
export function useAgentChoices(config, originalAgent = () => undefined) {
  const allowed = ref(null)
  const failed = ref(false)
  const agentChoices = computed(() => {
    if (!config.runtime) return filterAgentOptions(allowed.value, { include: originalAgent() })
    return allowed.value?.length ? filterAgentOptions(allowed.value) : []
  })
  const agentNotice = computed(() => {
    if (agentChoices.value.length) return ''
    if (failed.value) return 'Could not load available agents. Try again.'
    if (!allowed.value) return 'Loading available agents…'
    return 'No agents are available for this account on the active runtime.'
  })
  async function loadAgents() {
    allowed.value = null
    failed.value = false
    try {
      const result = await api.getAllowedAgents()
      if (Array.isArray(result?.agents)) allowed.value = result.agents
      else failed.value = true
    } catch { failed.value = true }
  }
  return { agentChoices, agentNotice, loadAgents }
}
