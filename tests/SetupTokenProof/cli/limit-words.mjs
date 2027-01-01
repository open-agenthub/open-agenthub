// What the CLI prints for each kind of limit: the sentences the fallback in claude/driver.js has to know.
import { createRequire } from 'node:module'
import { LOGINFILE, home, run, setMode } from './lib.mjs'
const P = 18453, { limitPatterns } = createRequire(import.meta.url)('../../../agent-runtime/claude/driver.js')
for (const claim of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included', 'overage', 'unknown_window']) {
  const d = home('words-' + claim, LOGINFILE()); await setMode('LOGIN=429&claim=' + claim, P)
  const r = await run(d, {}, ['-p', 'say ok'], { port: P }), line = r.out.trim().split('\n').pop()
  console.log((limitPatterns.some(p => p.pattern.test(line)) ? 'known  ' : 'MISSED ') + claim.padEnd(28) + line)
}
