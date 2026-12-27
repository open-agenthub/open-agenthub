import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import identity from '../../agent-runtime/common/git-identity.js'

const setupCliAuth = fileURLToPath(new URL('../../agent-runtime/common/setup-cli-auth.sh', import.meta.url))
const home = process.env.HOME
const install = credentials => identity.install({ home, credentials }, { setupCliAuth })
for (const count of [0, 1, 2]) {
  fs.writeFileSync('hangs', '')
  fs.writeFileSync('users', '')
  let last = performance.now(), gap = 0
  function tick() {
    const now = performance.now()
    gap = Math.max(gap, now - last)
    last = now
  }
  const timer = setInterval(tick, 50)
  const hosts = [19443, 20443].slice(0, count).concat(18443)
  await Promise.all([install(hosts.map(port => 'https://forgejo:old@127.0.0.1:' + port).join('\n')),
    install('https://forgejo:new@127.0.0.1:18443')])
  tick()
  clearInterval(timer)
  console.log(count, 'hanging hosts, max gap ms', Math.ceil(gap))
  assert.equal(new Set(fs.readFileSync('hangs', 'utf8').trim().split('\n').filter(Boolean)).size, count)
  assert.match(fs.readFileSync('users', 'utf8'), /^(first\n)+(second\n)+$/)
  assert.equal(JSON.parse(execFileSync('gt', ['api', 'user'])).login, 'second')
  assert.ok(gap < 500)
}
