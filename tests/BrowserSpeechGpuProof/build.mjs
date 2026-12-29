// Builds the single-file test page. Usage: node build.mjs CLIPS_DIR PACKAGES_DIR OUTPUT.html
// CLIPS_DIR holds refs.json and the clips from ../SpeechToTextProof,
// PACKAGES_DIR the node_modules directory with @huggingface/transformers.
import { readFileSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'

const [clipsDir, packages, output] = process.argv.slice(2)
if (!output) throw Error('usage: node build.mjs CLIPS_DIR PACKAGES_DIR OUTPUT.html')
const here = name => readFileSync(new URL(name, import.meta.url), 'utf8')
const models = JSON.parse(here('models.json'))
const suffix = { q8: '_quantized', q4: '_q4', q4f16: '_q4f16', fp16: '_fp16' }

// Sizes come from the host at the pinned revision, so the page cannot announce a stale number.
const listing = {}
for (const [key, repo] of Object.entries(models.repos)) {
  const response = await fetch(`${models.host}api/models/${repo.id}/revision/${repo.revision}?blobs=true`)
  if (!response.ok) throw Error(`${repo.id}: ${response.status}`)
  listing[key] = Object.fromEntries((await response.json()).siblings.map(f => [f.rfilename, f.size]))
}
const sizes = {}
for (const c of models.candidates) {
  const files = [...models.common, `onnx/encoder_model${suffix[c.encoder]}.onnx`, `onnx/decoder_model_merged${suffix[c.decoder]}.onnx`]
  sizes[c.key] = files.reduce((sum, file) => {
    if (!listing[c.repo][file]) throw Error(`${c.repo} has no ${file}`)
    return sum + listing[c.repo][file]
  }, 0)
}
const clips = {}
for (const [key, { file, ref }] of Object.entries(JSON.parse(readFileSync(join(clipsDir, 'refs.json')))))
  clips[key] = { ref, audio: readFileSync(join(clipsDir, basename(file))).toString('base64') }

const transformers = join(packages, '@huggingface/transformers')
const version = JSON.parse(readFileSync(join(transformers, 'package.json'))).version
const packed = path => gzipSync(readFileSync(path), { level: 9 }).toString('base64')
const block = (id, text) => `<script type="text/plain" id="${id}">${text}</script>\n`
const worker = here('worker.js')
const script = here('score.js') + here('page.js')
const build = `${createHash('sha256').update(here('page.html') + worker + script + here('models.json') + here('buffers.json')).digest('hex').slice(0, 10)}, Transformers.js ${version}`
const blocks = block('data', JSON.stringify({ build, models, sizes, clips, largestBuffer: JSON.parse(here('buffers.json')) }).replaceAll('<', '\\u003c')) +
  block('worker', worker) +
  block('library', packed(join(transformers, 'dist/transformers.min.js'))) +
  block('factory', packed(join(packages, 'onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs'))) +
  block('wasm', packed(join(packages, 'onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm')))
writeFileSync(output, here('page.html').replace('<!--DATA-->', () => blocks).replace('/*SCRIPT*/', () => script))
for (const c of models.candidates) console.log(c.key, (sizes[c.key] / 1e6).toFixed(1), 'MB')
console.log('built', output, build)
