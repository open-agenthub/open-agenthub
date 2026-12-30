// The line under "Developer settings": what is in there, and what of it the session uses, so a closed
// section does not hide a repository or a secret that was chosen.
export function developerNote({ repos = [], secrets = [], unattended = false, scheduled = false }) {
  const parts = ['Secrets', ...(scheduled ? [] : ['repositories']), 'Git access', ...(unattended && !scheduled ? ['allowed tools and commands'] : [])]
  const counts = [[repos.length, 'repository', 'repositories'], [secrets.length, 'secret', 'secrets']]
    .filter(([n]) => n).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`)
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}${counts.length ? ` · chosen: ${counts.join(', ')}` : ''}`
}
