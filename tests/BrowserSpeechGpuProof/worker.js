// One worker per model. Terminating it is the only way to get the WASM linear memory back
// (it never shrinks), and it drops the GPU device with it, so the next model starts clean.
const wasmMemories = []
WebAssembly.Memory = class extends WebAssembly.Memory {
  constructor(options) { super(options); wasmMemories.push(this) }
}
const gpu = { live: 0, peak: 0, largest: 0 }
let lost = null
let announceLoss
const deviceLost = new Promise((_, reject) => { announceLoss = reject })
deviceLost.catch(() => {})
if (self.GPUDevice) {
  const sizes = new WeakMap()
  const release = size => { gpu.live -= size }
  // The browser reports no GPU memory at all, so count what the runtime asks the device for.
  // Buffers dropped without destroy() are only noticed after garbage collection.
  const collected = new FinalizationRegistry(token => { if (!token.done) release(token.size) })
  const create = GPUDevice.prototype.createBuffer
  GPUDevice.prototype.createBuffer = function (descriptor) {
    const buffer = create.call(this, descriptor)
    const token = { size: descriptor.size, done: false }
    sizes.set(buffer, token)
    collected.register(buffer, token)
    gpu.live += token.size
    gpu.peak = Math.max(gpu.peak, gpu.live)
    gpu.largest = Math.max(gpu.largest, token.size)
    return buffer
  }
  const destroy = GPUBuffer.prototype.destroy
  GPUBuffer.prototype.destroy = function () {
    const token = sizes.get(this)
    if (token && !token.done) { token.done = true; release(token.size) }
    return destroy.call(this)
  }
  const request = GPUAdapter.prototype.requestDevice
  GPUAdapter.prototype.requestDevice = async function (...args) {
    const device = await request.apply(this, args)
    // The runtime can wait forever on a lost device instead of failing the call.
    device.lost.then(info => {
      if (info.reason === 'destroyed') return
      lost = Error('GPU device lost: ' + (info.message || info.reason))
      announceLoss(lost)
    })
    return device
  }
}
function memory() {
  return {
    wasm: wasmMemories.reduce((sum, m) => sum + m.buffer.byteLength, 0),
    gpuPeak: gpu.peak, gpuLive: gpu.live, gpuLargest: gpu.largest,
  }
}

let transcriber
const actions = {
  async load({ library, factory, wasm, host, repo, candidate }) {
    const { env, pipeline } = await import(URL.createObjectURL(library))
    env.allowLocalModels = false
    env.remoteHost = host
    // Both runtime files are part of the page. Without this they would come from a public CDN.
    env.backends.onnx.wasm.wasmPaths = { mjs: URL.createObjectURL(factory), wasm: URL.createObjectURL(wasm) }
    env.useWasmCache = false
    const files = {}
    transcriber = await pipeline('automatic-speech-recognition', repo.id, {
      revision: repo.revision,
      device: candidate.device,
      dtype: { encoder_model: candidate.encoder, decoder_model_merged: candidate.decoder },
      progress_callback: event => {
        if (event.status !== 'progress') return
        files[event.file] = event.loaded
        self.postMessage({ progress: Object.values(files).reduce((a, b) => a + b, 0) })
      },
    })
  },
  async transcribe({ audio, language }) {
    return (await transcriber(audio, { language, task: 'transcribe' })).text.trim()
  },
}
self.onmessage = async ({ data }) => {
  const start = performance.now()
  try {
    if (lost) throw lost
    const result = await Promise.race([actions[data.action](data), deviceLost])
    self.postMessage({ id: data.id, result, ms: performance.now() - start, memory: memory() })
  } catch (error) {
    // WASM aborts can throw plain numbers.
    self.postMessage({ id: data.id, error: String(error?.message ?? error), memory: memory() })
  }
}
