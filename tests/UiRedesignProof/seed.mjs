// Fills the rig with one session per state the shell shows, through the public API; questions come
// in the way the in-pod tool sends them, with the pod's own callback token.
// The two old failures need a date in the past, which no API sets: PSQL writes it to the rig's own database.
// Run: PSQL=… DB=… KUBECTL=… KUBECONFIG=… API=<rig>/api.mjs node seed.mjs
import { execFileSync } from 'node:child_process'
const kubectl = (...args) => execFileSync(process.env.KUBECTL, ['--kubeconfig', process.env.KUBECONFIG, '-n', 'agenthub-sessions', ...args], { encoding: 'utf8' })
function api(method, path, body) {
  const out = execFileSync('node', [process.env.API, 'alice', method, path, ...(body ? [JSON.stringify(body)] : [])], { encoding: 'utf8', env: { ...process.env, MAX: '200000' } })
  const at = out.indexOf(' '), status = Number(out.slice(0, at)), text = out.slice(at + 1).trim()
  if (status >= 300) throw new Error(`${method} ${path}: ${status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function pod(id) {
  for (let i = 0; i < 40; i++) {
    const found = JSON.parse(kubectl('get', 'pods', '-o', 'json')).items.find(p => p.metadata.name.includes(id))
    if (found) return found
    await sleep(500)
  }
  throw new Error(`no pod for ${id}`)
}

for (const session of api('GET', '/api/sessions')) api('DELETE', `/api/sessions/${session.id}`)
for (const project of api('GET', '/api/projects')) api('DELETE', `/api/projects/${project.id}`)
// A placeholder: the pods never run, but an unattended session is refused without a stored key.
api('PUT', '/api/credentials', { anthropicApiKey: 'placeholder-not-a-key' })
const office = api('POST', '/api/projects', { name: 'Office', color: null })
const shop = api('POST', '/api/projects', { name: 'Web shop', color: '#2746E6' })
const create = (title, project, extra = {}) => api('POST', '/api/sessions', { title, projectId: project.id, mode: 'Interactive', uiMode: 'terminal', agent: 'Claude', authMode: 'Subscription', autoApprove: false, ...extra })

const ids = {}
ids.running = create('Supplier invoices', office, { description: 'Downloads invoices and lists the amounts' }).id
ids.asking = create('Competitor prices', office).id
ids.routine = create('Monday report', office, { mode: 'Scheduled', authMode: 'ApiKey', schedule: '0 7 * * 1', timeZone: 'Etc/UTC', prompt: 'Summarise last week.' }).id
ids.code = create('Fix flaky checkout test with a title that is longer than the sidebar', shop).id
ids.asking2 = create('Dependency updates', shop).id
ids.done = create('Rewrite API docs', shop, { mode: 'Autonomous', authMode: 'ApiKey', prompt: 'Rewrite the docs.' }).id
ids.failed = create('Weekly stock check', shop, { mode: 'Autonomous', authMode: 'ApiKey', prompt: 'Check the stock.' }).id
ids.paused = create('Update job listings', office).id

ids.turn = create('Research trade fairs', office).id
ids.old1 = create('Nightly backup check', shop, { mode: 'Autonomous', authMode: 'ApiKey', prompt: 'Check the backup.' }).id
ids.old2 = create('Price import', shop, { mode: 'Autonomous', authMode: 'ApiKey', prompt: 'Import prices.' }).id

async function internal(id, path, body) {
  const found = await pod(id)
  const token = found.spec.containers.flatMap(c => c.env || []).find(e => e.name === 'AGENTHUB_CALLBACK_TOKEN')?.value
  const res = await fetch(`http://127.0.0.1:8080/internal/sessions/${id}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Token': token }, body: JSON.stringify(body) })
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`)
}
await internal(ids.asking, 'decisions', { question: 'Two shops show a price with and without a voucher. Which one belongs in the table?', options: ['Without voucher', 'With voucher', 'Both'], context: '38 of 40 products are filled in. The other two wait for this answer.' })
await internal(ids.asking2, 'decisions', { question: 'May I push the update branch and open a pull request?', options: ['Yes, push it', 'No'], context: '9 packages updated, all tests pass. Nothing gets merged.' })
await internal(ids.code, 'permission', { tool: 'Bash', input: JSON.stringify({ command: 'npm test -- checkout --repeat 10' }) })
await internal(ids.turn, 'notify', { message: 'I compared the stand prices on five websites.', event: 'question' })
for (const [id, phase] of [[ids.done, 'Succeeded'], [ids.failed, 'Failed'], [ids.old1, 'Failed'], [ids.old2, 'Failed']]) kubectl('annotate', 'pod', (await pod(id)).metadata.name, `proof/phase=${phase}`, '--overwrite')
await pod(ids.paused); await sleep(2500)
api('POST', `/api/sessions/${ids.paused}/pause`)
await sleep(2500)
execFileSync(process.env.PSQL, [process.env.DB, '-qc', `UPDATE sessions SET last_activity_at = now() - interval '23 days' WHERE id IN ('${ids.old1}', '${ids.old2}')`])
console.log(JSON.stringify({ ids, states: api('GET', '/api/sessions').map(s => `${s.title}: ${s.phase}${s.questionPending ? ' (asks)' : ''}`) }, null, 1))
