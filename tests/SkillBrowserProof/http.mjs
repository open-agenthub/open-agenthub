// See README.md. The real backend over HTTP: a few skills saved through the API, then 3000 more in the database.
import { startBackend } from './backend.mjs'
const { call, sql, stop, me } = await startBackend('http.mjs')
let failed = 0
const say = (ok, text) => { if (!ok) failed++; console.log((ok ? 'PASS ' : 'FAIL ') + text) }
try {
  const shop = (await call('POST', '/projects', { name: 'Web shop' })).body.id
  const made = (await call('POST', '/skills', { name: 'checkout', description: 'Two invoices', content: '# v1', projectId: shop, files: [{ path: 'run.sh', content: 'true' }] })).body
  await call('PUT', '/skills/' + made.id, { name: 'checkout', description: 'Two invoices', content: '# v2', comment: 'Both payments count' })
  await call('POST', '/skills', { name: 'notes', description: 'Weekly notes', content: '# notes' })

  const libraries = await call('GET', '/skills/libraries')
  say(libraries.status === 200 && libraries.body.total === 2 && libraries.body.searchByMeaning === false, 'libraries: ' + JSON.stringify(libraries.body))
  const page = (await call('GET', '/skills/browse?library=project:' + shop)).body, item = page.items[0]
  say(page.total === 1 && item.savedBy.kind === 'you' && item.comment === 'Both payments count' && item.fileCount === 1 && item.version === 2, 'browse: ' + JSON.stringify(item))
  say((await call('GET', '/skills/browse?q=weekly')).body.items.map(i => i.name).join() === 'notes', 'search over all libraries')
  say((await call('GET', '/skills/browse?session=missing')).status === 404, 'an unknown session is 404')
  say((await call('GET', '/skills/browse?limit=101')).status === 400, 'a limit above 100 is 400')
  say((await call('GET', `/skills/${made.id}/versions`)).body.every(v => v.savedBy.kind === 'you' && v.createdBy === me), 'versions carry savedBy and still createdBy')
  say((await call('GET', '/skills/' + made.id)).body.content === '# v2', 'one skill is still reached by its id')

  // Every skill of the page saved by a session of its own: the most lookups one page can cause.
  sql(`INSERT INTO skills (id, owner, name, description, version, search_text, updated_at) SELECT 'bulk'||i, '${me}', 'bulk-skill-'||i, repeat('What it is good for. ', 8), 3, repeat('word'||i||' invoice text ', 300), now() - i * interval '1 minute' FROM generate_series(1,3000) i;
    INSERT INTO skill_versions (skill_id, version, name, content, created_by, comment) SELECT 'bulk'||i, v, 'bulk-skill-'||i, 'x', 'session:s'||i, 'why' FROM generate_series(1,3000) i, generate_series(1,3) v;
    INSERT INTO sessions (id, owner, title, agent_session_id, callback_token, mode) SELECT 's'||i, '${me}', 'Session '||i, 'a'||i, 't'||i, 'Interactive' FROM generate_series(1,3000) i; ANALYZE;`)
  const named = (await call('GET', '/skills/browse?limit=100&offset=100')).body
  say(named.total === 3002 && named.nextOffset === 200 && named.items.every(i => i.savedBy.name?.startsWith('Session ')), '3002 skills: a page of 100, each with its session by name')
  for (const [name, url] of [['libraries', '/skills/libraries'], ['first page (50)', '/skills/browse'], ['page of 100', '/skills/browse?limit=100'], ['search that all 3000 match', '/skills/browse?q=invoice'], ['the same in the old search', '/skills/search?q=invoice&limit=50'], ['search that one matches', '/skills/browse?q=word77'], ['skills of a session', '/skills/browse?session=s5'], ['the old list', '/skills']]) {
    const times = []; let answer
    for (let i = 0; i < 12; i++) { const t = performance.now(); answer = await call('GET', url); times.push(performance.now() - t) }
    times.sort((a, b) => a - b)
    console.log(`TIME ${name}: middle ${Math.round(times[6])} ms, slowest ${Math.round(times[11])} ms, ${Math.round(answer.bytes / 1024)} KiB`)
  }
} catch (e) { say(false, String(e.stack || e)) } finally {
  stop()
}
console.log(failed ? failed + ' failed' : 'ALL PASS'); process.exit(failed ? 1 : 0)
