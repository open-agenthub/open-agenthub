const $ = id => document.getElementById(id)
const MB = 1e6
const data = JSON.parse($('data').textContent)
const { models, sizes, clips } = data
const candidates = models.candidates.map(c => ({ ...c, bytes: sizes[c.key] }))
// Options for the automated proof only, for example #clips=de-5-0,en-5-0&passes=1
const options = new URLSearchParams(location.hash.slice(1))
const wanted = options.get('clips')?.split(',')
const clipKeys = Object.keys(clips).filter(key => !wanted || wanted.includes(key))
const passes = Number(options.get('passes') ?? 2)

const state = { adapter: null, problem: '', runs: [], voice: [], path: '', busy: false }
const megabytes = bytes => bytes >= 1000 * MB ? (bytes / 1000 / MB).toFixed(2) + ' GB' : Math.round(bytes / MB) + ' MB'
const seconds = ms => (ms / 1000).toFixed(2)
const percent = value => (value * 100).toFixed(1) + ' %'
const name = c => `${c.repo} (${c.device === 'webgpu' ? 'graphics card' : 'processor'}, ` +
  `${c.encoder === c.decoder ? c.encoder : c.encoder + '/' + c.decoder})`

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}
function table(head, rows) {
  const node = element('table')
  const line = (cells, tag) => {
    const row = element('tr')
    for (const cell of cells) row.append(element(tag, cell))
    return row
  }
  node.append(line(head, 'th'), ...rows.map(r => line(r, 'td')))
  return node
}

// The runtime files are gzipped base64 inside the page, so nothing but the models is downloaded.
async function unpack(id, type) {
  const bytes = Uint8Array.from(atob($(id).textContent.trim()), c => c.charCodeAt(0))
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Blob([await new Response(stream).arrayBuffer()], { type })
}
let runtime
const getRuntime = () => runtime ??= Promise.all([
  unpack('library', 'text/javascript'), unpack('factory', 'text/javascript'), unpack('wasm', 'application/wasm'),
]).then(([library, factory, wasm]) => ({ library, factory, wasm }))

// ---- the computer ------------------------------------------------------------------------
async function inspect() {
  const box = $('computer')
  const lines = []
  try {
    if (!navigator.gpu) state.problem = 'This browser has no WebGPU. Use a current Chrome or Edge on a computer.'
    else {
      state.adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
      if (!state.adapter) state.problem = 'The browser found no usable graphics card (no WebGPU adapter). ' +
        'Update the graphics driver, and check that hardware acceleration is on in the browser settings under System.'
      else if (state.adapter.info.isFallbackAdapter)
        state.problem = 'The browser only offers a software replacement for the graphics card, which is slower than the processor.'
    }
  } catch (error) { state.problem = 'Asking for the graphics card failed: ' + error.message }
  const a = state.adapter
  if (a) {
    const { vendor, architecture, device, description } = a.info
    state.gpu = [description, vendor, architecture, device].filter(Boolean).join(', ') || 'unnamed'
    state.f16 = a.features.has('shader-f16')
    state.limits = `largest buffer ${mib(a.limits.maxBufferSize)}, largest binding ${mib(a.limits.maxStorageBufferBindingSize)}, ` +
      `half-float (shader-f16) ${state.f16 ? 'yes' : 'no'}`
    lines.push('Graphics card: ' + state.gpu, 'Limits: ' + state.limits)
  }
  state.machine = `${navigator.hardwareConcurrency} processor thread(s), ` +
    `memory ${navigator.deviceMemory ? navigator.deviceMemory + ' GB or more as reported by the browser (rounded, capped)' : 'not reported'}`
  lines.push('Computer: ' + state.machine)
  if (/Android|iPhone|iPad/i.test(navigator.userAgent)) lines.push('This looks like a phone or tablet. The test is meant for computers; the page may be closed by the system when memory runs out.')
  box.replaceChildren(...lines.map(l => element('p', l)))
  box.append(state.problem
    ? element('p', state.problem + (a ? '' : ' Only the processor models can run.'), 'bad')
    : element('p', 'WebGPU is available. Whether a model really runs is only known after trying it.', 'good'))
}
const mib = bytes => Math.round(bytes / 2 ** 20) + ' MiB'

// Checks that can be made before downloading anything. Free graphics memory is not among
// them: browsers do not reveal it, so running out only shows when loading.
function obstacle(candidate) {
  if (candidate.device !== 'webgpu') return ''
  if (!state.adapter) return state.problem
  if (state.problem && currentMode() === 'auto') return state.problem
  if (/fp?16/.test(candidate.encoder + candidate.decoder) && !state.f16)
    return 'The graphics card has no half-float support (shader-f16), which this variant needs.'
  const need = data.largestBuffer[candidate.key]
  const have = Math.min(state.adapter.limits.maxBufferSize, state.adapter.limits.maxStorageBufferBindingSize)
  if (need > have) return `This variant needs a ${mib(need)} buffer on the graphics card, but the limit is ${mib(have)}.`
  return ''
}

// ---- choosing ----------------------------------------------------------------------------
const currentMode = () => document.querySelector('input[name=mode]:checked').value
const byKey = key => candidates.find(c => c.key === key)
function chosen() {
  if (currentMode() === 'auto') {
    const large = byKey($('auto-model').value)
    // Do not announce or fetch a large model that is already known not to run here.
    return obstacle(large) ? [byKey('base-cpu')] : [large, byKey('base-cpu')]
  }
  return candidates.filter(c => $('pick-' + c.key).checked)
}
function renderChoices() {
  for (const c of candidates) {
    const row = element('label', undefined, 'row')
    const box = element('input')
    box.type = 'checkbox'
    box.id = 'pick-' + c.key
    const problem = obstacle(c)
    const f16Alternative = c.key.endsWith('-q4') && state.adapter && !state.f16
    box.checked = !problem && (f16Alternative || Boolean(c.selected))
    box.disabled = Boolean(problem)
    const text = element('span')
    text.append(element('strong', name(c)), ` ${megabytes(c.bytes)}, ${c.note}`)
    // The reason for a missing adapter is already shown above, once.
    if (problem) text.append(element('span', ' – ' + (problem === state.problem ? 'needs a graphics card with WebGPU' : problem), 'bad'))
    row.append(box, text)
    if (c.selected || c.device === 'wasm' || f16Alternative) $('more').before(row)
    else $('more').append(row)
    box.onchange = renderDownload
    if (c.device === 'webgpu' && c.repo !== 'base') {
      const option = element('option', `${name(c)}, ${megabytes(c.bytes)}`)
      option.value = c.key
      $('auto-model').append(option)
    }
  }
  $('auto-model').value = state.adapter && !state.f16 ? 'turbo-gpu-q4' : 'turbo-gpu'
}
const cacheName = 'transformers-cache'
async function isCached(candidate) {
  const repo = models.repos[candidate.repo]
  const suffix = { q8: '_quantized', q4: '_q4', q4f16: '_q4f16', fp16: '_fp16' }
  try {
    const cache = await caches.open(cacheName)
    for (const file of [`encoder_model${suffix[candidate.encoder]}`, `decoder_model_merged${suffix[candidate.decoder]}`])
      if (!await cache.match(`${models.host}${repo.id}/resolve/${repo.revision}/onnx/${file}.onnx`)) return false
    return true
  } catch { return false }
}
const minutes = bytes => { const m = Math.max(1, Math.round(bytes * 8 / 50e6 / 60)); return m === 1 ? 'a minute' : m + ' minutes' }
let renders = 0
async function renderDownload() {
  const turn = ++renders
  const auto = currentMode() === 'auto'
  $('auto-options').hidden = !auto
  $('models').hidden = auto
  const list = chosen()
  const missing = []
  for (const c of list) if (!await isCached(c)) missing.push(c)
  if (turn !== renders) return
  const bytes = missing.reduce((sum, c) => sum + c.bytes, 0)
  state.download = bytes
  let text = !list.length ? 'Tick at least one model.' : !bytes ? 'Everything needed is already downloaded.'
    : auto && missing.includes(byKey('base-cpu')) && missing.length > 1
      ? `Download when you press the button: ${megabytes(missing[0].bytes)}, plus ${megabytes(missing[1].bytes)} only if it has to switch.`
      : `Download when you press the button: ${megabytes(bytes)}.`
  if (bytes) text += ` That takes about ${minutes(bytes)} at 50 Mbit/s. Files are kept in this browser, so a second run does not download them again.`
  try {
    const { quota, usage } = await navigator.storage.estimate()
    if (quota - usage < bytes) text += ` Warning: the browser only allows ${megabytes(quota - usage)} more storage here. Private windows allow less than normal ones.`
  } catch { /* no estimate, no warning */ }
  if (turn !== renders) return
  $('download').textContent = text
  $('run').disabled = state.busy || !list.length
  $('run').textContent = bytes ? `Run test (downloads up to ${megabytes(bytes)})` : 'Run test'
}

// ---- running -----------------------------------------------------------------------------
class Stopped extends Error {}
class Model {
  constructor(candidate, onProgress) {
    this.candidate = candidate
    this.waiting = new Map()
    this.memory = {}
    const url = URL.createObjectURL(new Blob([$('worker').textContent], { type: 'text/javascript' }))
    this.worker = new Worker(url)
    this.worker.onmessage = ({ data }) => {
      if (data.progress !== undefined) return onProgress(data.progress)
      for (const [key, value] of Object.entries(data.memory)) this.memory[key] = Math.max(this.memory[key] ?? 0, value)
      const call = this.waiting.get(data.id)
      this.waiting.delete(data.id)
      if (data.error !== undefined) call.reject(Error(data.error))
      else call.resolve(data)
    }
    this.worker.onerror = event => this.fail(Error(event.message || 'The worker crashed, most likely because memory ran out.'))
  }
  call(action, payload = {}) {
    return new Promise((resolve, reject) => {
      // Stop can arrive while audio is decoded; a terminated worker would never answer.
      if (this.closed) return reject(this.closed)
      const id = Math.random()
      this.waiting.set(id, { resolve, reject })
      this.worker.postMessage({ id, action, ...payload })
    })
  }
  async load() {
    const { ms } = await this.call('load', {
      ...await getRuntime(), host: models.host, repo: models.repos[this.candidate.repo], candidate: this.candidate,
    })
    return ms
  }
  fail(error) {
    for (const call of this.waiting.values()) call.reject(error)
    this.waiting.clear()
  }
  close(error = new Stopped('Stopped')) {
    this.closed = error
    this.worker.terminate()
    this.fail(error)
  }
}
let active = null
let stopping = false
async function open(candidate) {
  if (stopping) throw new Stopped('Stopped')
  const label = name(candidate)
  const cached = await isCached(candidate)
  active = new Model(candidate, loaded => {
    show(`${label}: ${cached ? 'reading' : 'downloading'} ${megabytes(loaded)} of ${megabytes(candidate.bytes)}`, loaded / candidate.bytes)
  })
  show(`${label}: ${cached ? 'loading from this browser' : 'starting download'}…`, 0)
  return active
}
function close() {
  active?.close()
  active = null
}
function show(text, fraction) {
  $('status').textContent = text
  $('progress').hidden = fraction === undefined
  if (fraction !== undefined) $('progress').value = Math.min(1, fraction)
}
function explain(error) {
  const text = String(error.message ?? error)
  if (/device lost|device is lost|external Instance reference/i.test(text)) return 'The graphics card stopped responding or was reset (device lost). ' + text
  if (/fetch|network|load file|Could not locate/i.test(text)) return 'The model files could not be downloaded. Check the internet connection or a company firewall. ' + text
  if (/memory|allocat|OOM|createBuffer|buffer size|^\d+$/i.test(text)) return 'Not enough memory for this model (graphics card or browser). ' + text
  return text
}
async function pcm(bytes) {
  const context = new OfflineAudioContext(1, 1, 16000)
  return (await context.decodeAudioData(bytes.slice(0))).getChannelData(0)
}
const clipBytes = key => Uint8Array.from(atob(clips[key].audio), c => c.charCodeAt(0)).buffer
async function runClip(model, key) {
  const bytes = clipBytes(key)
  const start = performance.now()
  const audio = await pcm(bytes)
  const { result } = await model.call('transcribe', { audio, language: key.slice(0, 2) })
  return { text: result, ms: performance.now() - start }
}

async function measure(candidate, warmUp) {
  const run = { candidate, clips: new Map(), ok: false }
  state.runs.push(run)
  try {
    const cachedBefore = await isCached(candidate)
    let model = await open(candidate)
    run[cachedBefore ? 'cachedLoad' : 'firstLoad'] = await model.load()
    if (!cachedBefore && await isCached(candidate)) {
      // A second start is what a user sees every later time.
      close()
      model = await open(candidate)
      run.cachedLoad = await model.load()
    }
    if (warmUp) {
      show(`${name(candidate)}: warm-up clip`, 0)
      const { text, ms } = await runClip(model, clipKeys[0])
      if (!normalise(text).length) throw Error('The warm-up clip gave no text.')
      run.warmUp = ms
      state.path = `Took the graphics card: ${name(candidate)}. The adapter was found, the model loaded and transcribed a warm-up clip in ${seconds(ms)} s.`
      renderResults()
    }
    let step = 0
    for (let pass = 0; pass < passes; pass++) {
      for (const key of clipKeys) {
        show(`${name(candidate)}: clip ${key}, pass ${pass + 1} of ${passes}`, step++ / clipKeys.length / passes)
        const { text, ms } = await runClip(model, key)
        const clip = run.clips.get(key) ?? { text, ms: [], wer: wordErrorRate(clips[key].ref, text) }
        run.clips.set(key, clip)
        clip.ms.push(ms)
        if (clip.text !== text) clip.changed = text
        run.memory = { ...model.memory }
        renderResults()
      }
    }
    run.ok = true
  } catch (error) {
    if (active) run.memory = { ...active.memory }
    run.error = error instanceof Stopped ? 'Stopped' : explain(error)
    run.stopped = error instanceof Stopped
  } finally {
    close()
    renderResults()
  }
  return run
}
async function automatic() {
  const large = byKey($('auto-model').value)
  let reason = obstacle(large)
  if (!reason) {
    const run = await measure(large, true)
    if (run.ok || run.stopped) return
    reason = run.error
  }
  state.path = `Took the processor: ${name(byKey('base-cpu'))}. Reason: ${reason}`
  renderResults()
  await measure(byKey('base-cpu'))
}
async function exclusively(work) {
  state.busy = true
  stopping = false
  for (const id of ['run', 'forget', 'record', 'transcribe']) $(id).disabled = true
  $('stop').disabled = false
  try { await work(); show(stopping ? 'Stopped.' : 'Finished.') }
  catch (error) { show(error instanceof Stopped ? 'Stopped.' : explain(error)) }
  finally {
    close()
    state.busy = false
    $('stop').disabled = true
    $('forget').disabled = false
    $('record').disabled = !navigator.mediaDevices
    $('transcribe').disabled = !recording
    await renderDownload()
    renderText()
  }
}
$('run').onclick = () => exclusively(async () => {
  state.runs = []
  state.path = ''
  if (currentMode() === 'auto') return automatic()
  for (const c of chosen()) {
    if (stopping) break
    await measure(c)
  }
})
$('stop').onclick = () => { stopping = true; close() }
$('forget').onclick = async () => {
  await caches.delete(cacheName)
  show('Downloaded models deleted.')
  renderDownload()
}

// ---- showing results ---------------------------------------------------------------------
function summary(run) {
  const of = (lang, length) => [...run.clips].filter(([k]) => k.startsWith(lang) && (!length || k.split('-')[1] === length)).map(([, c]) => c)
  const time = (length, pass) => {
    const values = of('', length).map(c => c.ms[pass]).filter(v => v !== undefined)
    return values.length ? seconds(mean(values)) : '–'
  }
  const wer = lang => of(lang).length ? percent(mean(of(lang).map(c => c.wer))) : '–'
  const load = ms => ms === undefined ? '–' : seconds(ms)
  const m = run.memory ?? {}
  return [name(run.candidate), megabytes(run.candidate.bytes), load(run.firstLoad), load(run.cachedLoad),
    ['5', '10', '20'].map(l => time(l, 0)).join(' / '), ['5', '10', '20'].map(l => time(l, 1)).join(' / '),
    wer('de'), wer('en'), m.wasm ? mib(m.wasm) : '–', m.gpuPeak ? mib(m.gpuPeak) : '–',
    run.error ?? (run.ok ? 'complete' : 'running')]
}
const HEAD = ['Model', 'Download', 'First load incl. download (s)', 'Later load (s)', 'First pass 5/10/20 s clip (s)',
  'Second pass 5/10/20 s clip (s)', 'German errors', 'English errors', 'Processor memory', 'Graphics memory', 'State']
function renderResults() {
  $('path').hidden = !state.path
  $('path').textContent = state.path
  $('results').replaceChildren(table(HEAD, state.runs.map(summary)),
    element('p', 'Errors = share of words that are wrong, missing or added (word error rate); lower is better. ' +
      'Memory = what the speech runtime itself requested; the browser and the graphics driver need more. Chrome shows totals under Menu, More tools, Task manager.', 'muted'))
  renderText()
}
function renderText() {
  const out = ['Speech model test, #828', `Page build: ${data.build}`, `Date: ${new Date().toISOString()}`, `Browser: ${navigator.userAgent}`,
    `Graphics card: ${state.gpu ?? 'none'}`, `Limits: ${state.limits ?? '-'}`, `Computer: ${state.machine}`]
  if (state.problem) out.push(`Problem: ${state.problem}`)
  if (state.path) out.push(`Automatic: ${state.path}`)
  for (const run of state.runs) {
    out.push('', '== ' + run.candidate.key)
    summary(run).forEach((value, i) => out.push(`${HEAD[i]}: ${value}`))
    if (run.memory?.gpuLargest) out.push(`Largest graphics buffer: ${mib(run.memory.gpuLargest)}`)
    for (const [key, c] of [...run.clips])
      out.push(`${key} | ${c.ms.map(seconds).join(' / ')} s | ${percent(c.wer)} | ${c.text}` + (c.changed ? ` | second pass differed: ${c.changed}` : ''))
  }
  for (const v of state.voice)
    out.push('', `== own recording, ${v.language}, ${v.length.toFixed(1)} s, ${v.model}`, v.error ?? `${seconds(v.ms)} s` + ($('include-voice').checked ? ` | ${v.text}` : ' | text left out'))
  $('text').value = out.join('\n')
  $('copy').disabled = !state.runs.length && !state.voice.length
}
$('include-voice').onchange = renderText
$('copy').onclick = async () => {
  renderText()
  try {
    await navigator.clipboard.writeText($('text').value)
    $('copied').textContent = 'Copied.'
  } catch {
    $('text').select()
    $('copied').textContent = 'Press Ctrl+C (Mac: Cmd+C) to copy the selected text.'
  }
}

// ---- microphone --------------------------------------------------------------------------
let recorder = null
let recording = null
const LANGUAGES = ('en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl ' +
  'kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su').split(' ')
function renderLanguages() {
  const names = new Intl.DisplayNames(['en'], { type: 'language' })
  const own = navigator.language.split('-')[0]
  for (const code of [...LANGUAGES].sort((a, b) => names.of(a).localeCompare(names.of(b)))) {
    const option = element('option', names.of(code === 'jw' ? 'jv' : code))
    option.value = code
    $('language').append(option)
  }
  $('language').value = LANGUAGES.includes(own) ? own : 'en'
}
$('record').onclick = async () => {
  if (recorder) return recorder.stop()
  let stream
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }) }
  catch (error) { return show(`The microphone could not be used: ${error.message}. Allow it in the browser and try again.`) }
  const parts = []
  recorder = new MediaRecorder(stream)
  recorder.ondataavailable = event => parts.push(event.data)
  // The models hear 30 seconds at most.
  const limit = setTimeout(() => recorder?.stop(), 29000)
  recorder.onstop = async () => {
    clearTimeout(limit)
    stream.getTracks().forEach(t => t.stop())
    const blob = new Blob(parts, { type: recorder.mimeType })
    recorder = null
    recording = await blob.arrayBuffer()
    $('playback').src = URL.createObjectURL(blob)
    $('playback').hidden = false
    $('record').textContent = 'Record again'
    $('transcribe').disabled = false
    show('Recording ready.')
  }
  recorder.start()
  $('record').textContent = 'Stop recording'
  show('Recording, up to 29 seconds…')
}
$('transcribe').onclick = () => exclusively(async () => {
  const audio = await pcm(recording)
  const language = $('language').value
  const auto = currentMode() === 'auto'
  for (const c of chosen()) {
    const entry = { model: name(c), language, length: audio.length / 16000 }
    state.voice.push(entry)
    try {
      const blocked = obstacle(c)
      if (blocked) throw Error(blocked)
      const model = await open(c)
      await model.load()
      show(`${name(c)}: transcribing your recording`)
      const start = performance.now()
      entry.text = (await model.call('transcribe', { audio, language })).result
      entry.ms = performance.now() - start
    } catch (error) { entry.error = error instanceof Stopped ? 'Stopped' : explain(error) }
    close()
    $('voice').replaceChildren(table(['Model', 'Language', 'Seconds', 'Text'],
      state.voice.map(v => [v.model, v.language, v.ms ? seconds(v.ms) : '–', v.error ?? v.text])))
    if (stopping || auto && !entry.error) break
  }
})

document.querySelectorAll('input[name=mode]').forEach(r => { r.onchange = renderDownload })
$('auto-model').onchange = renderDownload
renderLanguages()
inspect().then(() => {
  renderChoices()
  $('record').disabled = !navigator.mediaDevices
  return renderDownload()
})
