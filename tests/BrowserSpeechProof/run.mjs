import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'

const [engine, model, threadsArg = '2'] = process.argv.slice(2)
const threads = Number(threadsArg)
const cpp = engine === 'cpp'
const refs = JSON.parse(readFileSync('clips/refs.json'))
const server = createServer((req, res) => {
  if (threads > 1 || cpp) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
  }
  res.setHeader('Cache-Control', 'max-age=3600')
  const file = req.url.slice(1)
  if (!file) return res.end('<!doctype html>')
  if (!/^(main\.js|transformers\.min\.js|ort-[\w.-]+\.(wasm|mjs)|(tiny|base)(\.bin|\/(onnx\/)?\w+\.(json|onnx))|clips\/[\w-]+\.webm)$/.test(file))
    return res.writeHead(404).end()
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
  async function load() {
    return page.evaluate(async ({cpp, model, threads}) => {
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
  }
  const session = await browser.newBrowserCDPSession()
  for (const p of (await session.send('SystemInfo.getProcessInfo')).processInfo)
    if (p.type === 'renderer') console.log(readFileSync('/proc/' + p.id + '/status','utf8').match(/VmHWM:.*/)[0])
  await page.reload()
  console.log('cached', JSON.stringify(await load()))
} finally {
  await browser.close()
  server.close()
}
