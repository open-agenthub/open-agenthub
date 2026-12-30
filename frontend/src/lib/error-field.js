// The hub returns validation messages as text. Match specific fields before broader categories.
const targets = [
  [/repository URL|repositories|clone URL/i, '.manual input'],
  [/branch name/i, '.manual .branch'],
  [/git (?:token|PAT)/i, '[data-git-pat-picker] :is(input, select)'],
  [/system prompt/i, '[data-system-prompt]'],
  [/cpu limit/i, '[data-resource="cpuLimit"]'],
  [/memory limit/i, '[data-resource="memoryLimit"]'],
  [/\bcpu\b/i, '[data-resource="cpu"]'],
  [/\bmemory\b/i, '[data-resource="memory"]'],
  [/allowedCommands|command|shell rule/i, '[data-policy="allowedCommands"]'],
  [/allowedMcpTools|MCP tool/i, '[data-policy="allowedMcpTools"]'],
  [/allowedTools|tool pattern/i, '[data-policy="allowedTools"]'],
  [/ephemeral.*name|API name/i, '[data-ephemeral-name]'],
  [/specUrl|API URL|OpenAPI|GraphQL|ephemeral/i, '[data-ephemeral-url]'],
  [/mcp/i, '[data-mcp-config]'],
  [/image/i, '[data-image]'],
  [/repository|git/i, '.manual input'],
  [/run.?as.?root/i, '[data-root]']
]

/** The field of the form that a message is about, or null. The caller opens the section it is in. */
export function errorField(form, message) {
  const selector = targets.find(([pattern]) => pattern.test(message || ''))?.[1]
  return (selector && form?.querySelector(selector)) || null
}
