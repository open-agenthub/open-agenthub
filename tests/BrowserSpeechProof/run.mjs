import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'

const [engine, model, threadsArg = '2'] = process.argv.slice(2)
const threads = Number(threadsArg)
const cpp = engine === 'cpp'
const refs = JSON.parse(readFileSync('clips/refs.json'))
// Only serve known assets. The scratch directory also contains raw recordings.
const assets = new Map()
for (const name of ['main.js', 'transformers.min.js', 'ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.jsep.wasm', ...Object.values(refs).map(r => r.file)])
  assets.set('/' + name, name)
for (const size of ['tiny', 'base', 'small']) {
  assets.set('/' + size + '.bin', size + '.bin')
  for (const name of ['config.json', 'generation_config.json', 'tokenizer_config.json',
    'tokenizer.json', 'preprocessor_config.json', 'onnx/encoder_model_quantized.onnx',
    'onnx/decoder_model_merged_quantized.onnx'])
    assets.set('/' + size + '/' + name, size + '/' + name)
}
const server = createServer((req, res) => {
  if (threads > 1 || cpp) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
  }
  res.setHeader('Cache-Control', 'max-age=3600')
  if (req.url === '/') return res.end('<!doctype html>')
  const file = assets.get(req.url)
  if (!file) return res.writeHead(404).end()
  res.setHeader('Content-Type', file.endsWith('js') ? 'text/javascript; charset=utf-8' :
    file.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream')
  res.end(readFileSync(file))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(180000)
  page.on('pageerror', e => console.error(e))
  page.on('console', m => console.error(m.text()))
  const origin = 'http://127.0.0.1:' + server.address().port
  page.on('request', r => {
    if (!r.url().startsWith(origin + '/') && /^https?:/.test(r.url())) throw Error(r.url())
  })
  await page.goto(origin)
  console.log(browser.version(), engine, model, threads, await page.evaluate(async () => ({
    isolated: crossOriginIsolated, adapter: (await navigator.gpu?.requestAdapter())?.info?.description ?? null
  })))
  const session = await browser.newBrowserCDPSession()
  const heap = await page.context().newCDPSession(page)
  async function memory(stage) {
    for (const p of (await session.send('SystemInfo.getProcessInfo')).processInfo)
      if (p.type === 'renderer') console.log(stage, readFileSync('/proc/' + p.id + '/status','utf8').match(/VmHWM:.*/)[0])
    console.log(stage, await heap.send('Runtime.getHeapUsage'),
      await page.evaluate(() => window.memories.map(ref => ref.deref()?.buffer.byteLength)))
  }
  async function load() {
    return page.evaluate(async ({cpp, model, threads}) => {
      // Weak references avoid retaining discarded inference buffers during profiling.
      window.memories = []
      WebAssembly.Memory = class extends WebAssembly.Memory {
        constructor(options) {
          super(options)
          memories.push(new WeakRef(this))
        }
      }
      const start = performance.now()
      if (cpp) {
        let segments = [], finish
        function log(line) {
          console.log(line)
          if (/^\[.*-->/.test(line)) segments.push(line.split(']').slice(1).join(']').trim())
          if (line.includes('total time') && finish) finish(segments.join(' '))
        }
        await new Promise((resolve, reject) => {
          window.Module = {print: log, printErr: log, onRuntimeInitialized: resolve, onAbort: reject}
          const script = document.createElement('script')
          script.src = '/main.js'
          script.onerror = reject
          document.head.append(script)
        })
        const data = await (await fetch('/' + model + '.bin')).arrayBuffer()
        Module.FS_createDataFile('/', 'model.bin', new Uint8Array(data), true, true)
        const id = Module.init('model.bin')
        if (!id) throw Error('init failed')
        window.transcribe = (audio, lang) => new Promise((resolve, reject) => {
          segments = []
          finish = resolve
          if (Module.full_default(id, audio, lang, threads, false)) reject(Error('decode failed'))
        })
      } else {
        const {env, pipeline} = await import('/transformers.min.js')
        env.allowLocalModels = true
        env.allowRemoteModels = false
        env.localModelPath = '/'
        env.backends.onnx.wasm.wasmPaths = location.origin + '/'
        env.backends.onnx.wasm.numThreads = threads
        const pipe = await pipeline('automatic-speech-recognition', model, {device:'wasm', dtype:'q8'})
        window.transcribe = async (audio, language) => (await pipe(audio, {language, task:'transcribe'})).text
      }
      return [performance.now() - start, performance.getEntriesByType('resource').map(r =>
        [r.name, r.encodedBodySize, r.transferSize])]
    }, {cpp, model, threads})
  }
  console.log('cold', JSON.stringify(await load()))
  await memory('loaded')
  for (const [key, {file}] of Object.entries(refs)) {
    await page.evaluate(async ({key, file}) => {
      const bytes = await (await fetch('/' + file)).arrayBuffer()
      const start = performance.now()
      const ctx = new OfflineAudioContext(1, 1, 16000)
      const pcm = (await ctx.decodeAudioData(bytes)).getChannelData(0)
      window.result = null
      transcribe(pcm, key.slice(0, 2)).then(text => {
        window.result = [key, (performance.now() - start)/1000, text]
      }).catch(e => console.error(String(e)))
    }, {key, file})
    console.log(JSON.stringify(await (await page.waitForFunction(() => window.result)).jsonValue()))
    if (key === 'de-5-0') await memory('first')
  }
  await memory('complete')
  await page.reload()
  console.log('cached', JSON.stringify(await load()))
} finally {
  await browser.close()
  server.close()
}
