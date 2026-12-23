// Re-renders a finished take's label strip with other texts, without a retake. A retake is not
// always possible: clip C's collaborator take changes the session (its follow-up stays in the
// conversation), so the next take would start from a different screen.
// Usage: NODE_PATH=/opt/session-agent/node_modules CDP=http://<browser-pod>:9222 \
//   node restrip.cjs <take dir> '<json: {"demo": {"old": "new"}, "who": {...}, "text": "neutral text"}>'
// then encode.mjs again.
const fs = require('node:fs')
const path = require('node:path')
const { open, renderStrips } = require('./reel-lib.cjs')
;(async () => {
  const [dir, json] = process.argv.slice(2)
  const map = JSON.parse(json || '{}')
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'frames.json'), 'utf8'))
  const labels = meta.strip.segments.map(s => ({ ...s,
    demo: map.demo?.[s.demo] ?? s.demo, who: map.who?.[s.who] ?? s.who, badge: map.badge?.[s.badge] ?? s.badge }))
  const b = await open({ variant: meta.variant })
  const files = await renderStrips(b, dir, labels, map.text)
  meta.strip.segments = labels.map((l, i) => ({ ...l, file: files[i] }))
  fs.writeFileSync(path.join(dir, 'frames.json'), JSON.stringify(meta, null, 1))
  console.log('strips:', [...new Set(files)].join(' '))
  process.exit(0)
})().catch(e => { console.error(e); process.exit(1) })
