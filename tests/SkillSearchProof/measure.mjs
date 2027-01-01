// See README.md.
import crypto from 'node:crypto'
import { startBackend } from '../SkillBrowserProof/backend.mjs'

const started = performance.now()
const { call, sql, stop, me } = await startBackend('measure.mjs')
const ms = from => `${Math.round(performance.now() - from)} ms`
console.log('ready after', ms(started))
const QUERIES = { 'in every skill': 'everyword', 'in one skill': 'word77only', 'in none': 'nosuchword', 'two words': 'everyword w123', 'part of a name': 'bulk-skill-29' }

async function searches(label, rounds) {
  for (const [name, query] of Object.entries(QUERIES)) {
    const times = []
    let answer
    for (let i = 0; i < rounds; i++) {
      const from = performance.now()
      answer = await call('GET', `/skills/search?limit=50&q=${encodeURIComponent(query)}`)
      times.push(performance.now() - from)
    }
    times.sort((a, b) => a - b)
    const digest = crypto.createHash('sha256').update(JSON.stringify(answer.body)).digest('hex').slice(0, 8)
    console.log(`${label} | ${name}: middle ${Math.round(times[rounds >> 1])} ms, slowest ${Math.round(times.at(-1))} ms, ${answer.status}, ${answer.body.length} hits, ${digest}`)
  }
}

try {
  const seed = Number(process.env.SEED || 0)
  if (seed) sql(`INSERT INTO skills (id, owner, name, description, search_text, updated_at)
    SELECT 'bulk' || i, '${me}', 'bulk-skill-' || i, 'What skill ' || i || ' is good for.',
      'everyword word' || i || 'only ' || (SELECT string_agg('w' || (hashint4(i * 1000 + k) & 16383), ' ') FROM generate_series(1, 480) k),
      timestamptz '2026-01-01' + i * interval '1 minute' FROM generate_series(1, ${seed}) i; ANALYZE skills;`)
  console.log(sql("SELECT count(*) || ' skills, ' || round(avg(length(search_text))) || ' characters each, PostgreSQL ' || current_setting('server_version') FROM skills"))
  const column = sql("SELECT count(*) FROM pg_attribute WHERE attrelid = 'skills'::regclass AND attname = 'search_vector'") === '1'
  const left = () => Number(sql('SELECT count(*) FROM skills WHERE search_vector IS NULL'))
  if (!column) console.log('no column')
  else if (left()) {
    console.log(left(), 'skills still to fill')
    await searches('while filling', 1)
    while (left()) await new Promise(ok => setTimeout(ok, 200))
    console.log('filled', ms(started), 'after the start of the process')
  }
  await searches('search', 9)
  const saves = []
  for (let i = 0; i < 20; i++) {
    const from = performance.now()
    const { status, body } = await call('POST', '/skills', { name: `saved-${i}`, description: 'Sample', content: Array.from({ length: 480 }, (_, k) => 'w' + (i * 7919 + k * 104729) % 16384).join(' ') })
    saves.push(performance.now() - from)
    if (status >= 300) throw new Error('save: ' + status)
    await call('DELETE', '/skills/' + body.id)
  }
  saves.sort((a, b) => a - b)
  console.log(`save: middle ${Math.round(saves[10])} ms, slowest ${Math.round(saves[19])} ms`)
} finally { stop() }
