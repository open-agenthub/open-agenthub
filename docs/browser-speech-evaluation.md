# Local dictation fallback (#828)

**Recommended order for browser dictation**

1. Try the browser's own speech recognition.
2. If unavailable or unsuccessful, offer the configured or bundled server
   when present. Explain where audio goes and get consent before recording.
3. If neither works or the user declines server processing, offer the local
   model on opted-in desktops. Keep it disabled on phones unless device
   testing establishes enough memory for the model alongside the workspace.

**Recommend Transformers.js 3.7.2 with multilingual Whisper base q8,
single-thread WASM, for an opt-in desktop pilot.** It ran without changing
hub isolation policy. The 10 s mean was 2.59 s versus 7.18 s for whisper.cpp
base, with German WER 22.7% versus 20.1%. The price is about 2.33 GiB peak
renderer RSS. Keep it off by default pending memory testing. Prefer the
existing configured service on constrained devices. Tiny loses too much
German accuracy. Two threads saved under a second per bucket for base,
insufficient reason to isolate the whole hub.

## What was measured

[Reproduction](../tests/BrowserSpeechProof/README.md) on Linux, Core Ultra 7 265H,
four CPU quota, headless Chromium 161.0.8219.4. The recommended configuration
used one inference thread on this session pod's CPU. These timings do not
predict typical laptop performance. Other rows specify their thread counts. One fresh browser per row,
one pass over the twelve #651 clips in the same order. Two per language and
length. German short clips are telephone speech, the rest read speech.
English long clips are 18.5 and 18.2 s. The #651 encoder makes mono 48 kHz
WebM/Opus at 32 kb/s. VoiceInput requests 64 kb/s today. This preserves
the benchmark inputs but does not measure live microphone capture.

Time starts with WebM bytes in memory, includes browser decode to mono
16 kHz and ends at final text, including first inference costs in the first
bucket. Default decoding with explicit de/en, no translation. Mean of four
times per bucket and six normalized clip WERs per language (lower is better).
Short sentences weigh as much as long ones. Treat differences as directional.
No WebGPU adapter from requestAdapter(). All results are WASM.

| Multilingual model | Threads | 5 s | 10 s | 20 s | DE WER | EN WER | Peak MiB |
|---|---:|---:|---:|---:|---:|---:|---:|
| whisper.cpp tiny GGML | 2 | 3.75 | 3.09 | 4.24 | 39.3% | 7.9% | 530 |
| whisper.cpp base GGML | 2 | 6.60 | 7.18 | 9.92 | 20.1% | 6.6% | 738 |
| Transformers.js tiny q8 | 2 | 0.75 | 0.89 | 1.31 | 57.6% | 12.2% | 1541 |
| Transformers.js base q8 | 2 | 1.52 | 1.93 | 2.60 | 22.7% | 7.9% | 2385 |
| Transformers.js base q8 | 1 | 2.14 | 2.59 | 3.32 | 22.7% | 7.9% | 2387 |
| whisper.cpp small GGML | 2 | 29.11 | 34.95 | 34.58 | 11.8% | 2.6% | 1758 |
| Transformers.js small q8 | 1 | 10.36 | 9.85 | 13.52 | 15.1% | 3.2% | 4818 |

| Model | Threads | Cold MB | Reload MB | Cold ms | Reload ms |
|---|---:|---:|---:|---:|---:|
| whisper.cpp tiny | 2 | 79.50 | 77.69 | 248 | 198 |
| whisper.cpp base | 2 | 149.76 | 147.95 | 363 | 357 |
| Transformers.js tiny | 2 | 66.13 | 21.60 | 1124 | 430 |
| Transformers.js base | 2 | 102.19 | 21.60 | 1286 | 524 |
| Transformers.js base | 1 | 102.19 | 21.60 | 1173 | 552 |
| whisper.cpp small | 2 | 489.41 | 487.60 | 1096 | 1277 |
| Transformers.js small | 1 | 274.39 | 21.60 | 1972 | 1070 |

Cold starts at script import and ends at initialized model, excluding inference.
Reload uses the same profile. Decimal MB of transferred bodies including code,
tokenizer and weights, excluding headers, cached reads and test audio.
Loopback, no compression or throttling. Real first use also needs network time
(e.g. 100 MB takes about 40 s at 20 Mbit/s before overhead).
The HTTP cache alone fetched the entire GGML file again. Transformers.js
reused model files but fetched the 21.60 MB runtime WASM again.
Memory is the single tab renderer's Linux VmHWM before reload, including
worker threads and shared mappings, excluding browser and GPU processes.
It is neither JS heap nor incremental private memory.

### Is small worth it?

Both small models ran to completion. The faster one needed 4.7 GiB peak
and nearly ten seconds for a ten-second clip. The more accurate one
downloaded almost half a gigabyte and took over half a minute for that
bucket. Neither looks suitable for conversational turns. The
[bundled server](bundled-speech.md) reached 8% German WER at 4.7 s for
that bucket with small and beam 5. Browser defaults and converted weights
differ, so this is a comparison of deployment options, not a controlled
test of beam width. Prefer server small for German accuracy where sending
audio to the configured endpoint is acceptable.

### Why the renderer grows

In a second single-thread base run, renderer high water rose from 680 MiB
after model initialization to 1,527 MiB after one short utterance and
2,376 MiB after all twelve. The observed WASM linear memory grew from
283 to 847 MiB at first inference and stayed there. At the end the live
JS heap was 27 MiB and the debugger reported 503 MiB of backing storage.
These are snapshots with different accounting, not additive peak components.
They implicate inference buffers alongside the loaded ONNX sessions.
They cannot attribute every page of peak RSS to a particular tensor or
separate allocator retention from transient copies.

Test q4 with compatible kernels before assuming a win. Smaller weights
can reduce transfer but do not proportionally shrink activations, decoder
state or duplicate buffers. This export pads encoder input to a 30 s
window (480,000 samples). Shorter chunks can bound decoder work but
repeat encoding and risk splitting words. Limit concurrency to one,
release intermediate tensors promptly and terminate idle workers to reclaim
linear memory. Measure again on devices. Even tiny exceeded 1.5 GiB here.

## Deployment constraints

- The stock whisper.cpp example runs a background pthread even for a single
  inference thread. Both threaded builds need SharedArrayBuffer and a secure,
  cross-origin isolated context. A separate single-thread cpp port would need
  its own evaluation. See [isolation requirements](https://developer.mozilla.org/en-US/docs/Web/API/Window/crossOriginIsolated).
- Neither frontend/nginx.conf nor the chart's ingress template supplies
  isolation. For threaded deployment serve the top document with
  `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`, propagate COEP to workers
  and nested documents and verify crossOriginIsolated. Cover SPA fallback
  and /assets/ separately because nginx locations with add_header override
  inheritance. Preserve headers through ingress and check direct /api routes.
- BrowserPane uses a WebSocket and canvas. FilePreview frames blob PDFs
  (including converted office documents), and HTML downloads separately.
  No external frame dependency was evident in these paths. Cross-origin
  frames without compatible isolation can be blocked, other external resources
  need CORS or suitable CORP, and popup login can lose its opener. Test PDF,
  artifact previews, browser and sign-in before any global change. This was
  a source review, not an isolated hub deployment.
- Bundle pinned worker and runtime files under versioned same-origin assets.
  Mirror verified weights via frontend, backend or operator storage with
  explicit immutable URLs and correct application/wasm MIME. Disable remote
  model resolution and set local WASM paths. Permit external hosting only by
  operator opt-in with CORS and a precise connect-src allowlist. For local
  assets allow self in connect-src and worker-src, self and
  'wasm-unsafe-eval' in script-src. Check generated blob workers before
  enabling threads. Avoid broad unsafe-eval. Cache all large files explicitly
  by revision, handle eviction and offer removal.
- whisper.cpp and GGML weights declare MIT. Transformers.js declares
  Apache-2.0, ONNX Runtime Web MIT. Original Whisper weights are MIT,
  both tested ONNX model cards declare Apache-2.0. Retain upstream notices
  and check conversion and tokenizer terms before redistribution.

## Rollout after #821

1. Offer a hub opt-in for browser mode. Keep configured server modes unchanged.
   In VoiceInput follow the order above when native recognition is missing or
   fails (network, unsupported language or unavailable service). Stop native
   recognition first. Explain the download and ask for a fresh recording.
   Native audio may already have reached its provider. Only the local retry
   keeps audio on device. Respect microphone denial, policy and cancellation.
2. Run one lazy worker per active composer, decode a supported recorder format,
   pass the language and return editable draft text. Support cancellation,
   timeout and idle teardown. On failure keep typing available and never
   silently upload. Probe the adapter and validate a compatible model before
   any future WebGPU acceleration. Keep WASM available on adapter failure.
3. For #833 reuse the worker across turns. Require explicit conversation
   activation, pause capture during playback, submit one final utterance
   per turn and resume only after playback. Stop cancels capture, inference
   and playback. Confirm uncertain transcripts before automatic submission.

Phones were **not measured**. The [runtime support matrix](https://onnxruntime.ai/docs/get-started/with-javascript/web.html)
lists WASM for Android Chrome and iOS Safari, WebGPU on Android Chrome
but no iOS Safari WebGPU backend. Feature-test rather than inferring runtime
support from the browser API. The [WASM32 address ceiling](https://onnxruntime.ai/docs/tutorials/web/large-models.html)
of 4 GiB is no guarantee of available tab memory. Device and OS pressure can
kill the tab well below that. Test real capture (including MP4 on iOS),
repeated turns, heat and memory pressure before enabling on phones.

## Larger models with WebGPU

Status: **not measured on a real GPU yet**, so this section holds facts and no model choice.
The owner asked for a larger multilingual model and approved a switch by device: WebGPU when it
really works, otherwise base on the CPU. Session pods have no adapter, so the measurement runs on
the owner's computer with a [self-contained test page](../tests/BrowserSpeechGpuProof/README.md).
A page on a server was rejected: a file that is double-clicked needs no hosting, and Chromium
treats it as a secure context with WebGPU, microphone and cache storage.

### Which exports exist

All are multilingual, pinned by revision in `models.json`, and load with Transformers.js 4.3.2 on
WebGPU. MB are decimal and include tokenizer and configuration. The last three columns are what the
runtime requested while loading on a software adapter, without inference, which needs more.

| Model | Encoder / decoder | Download MB | GPU buffers MiB | Largest buffer MiB | WASM MiB |
|---|---|---:|---:|---:|---:|
| base | q4f16 | 86 | 230 | 51 | 383 |
| small | q4f16 | 203 | 417 | 76 | 703 |
| medium | q4f16 | 521 | 795 | 101 | 1147 |
| large-v3-turbo | q4f16 | 566 | 793 | 127 | 983 |
| small | fp16 / q4 | 413 | 845 | 152 | 1051 |
| medium | fp16 / q4 | 1088 | 1439 | 203 | 1839 |
| large-v3-turbo | fp16 / q4 | 1611 | 2043 | 253 | 2595 |
| base | q4 | 145 | 439 | 101 | 685 |
| small | q4 | 302 | 740 | 152 | 1177 |
| medium | q4 | 683 | 1254 | 203 | 1972 |
| large-v3-turbo | q4 | 762 | 1246 | 253 | 1714 |

GPU buffers are the peak. WASM memory stays allocated until the worker ends. The f16 variants need
the optional `shader-f16` feature, q4 does not. The largest buffer is the token embedding: an
adapter whose storage binding limit is the WebGPU default of 128 MiB can only take the q4f16
exports of the larger models. The declared licence is Apache-2.0 for the base, small and medium
exports and MIT for large-v3-turbo. Other exports of the same models exist, some
of them without a declared licence. q8 was left out for WebGPU and serves the CPU.

### CPU numbers with the newer library

The page uses Transformers.js 4.3.2, the tables above 3.7.2. Rerunning the original scripts on
freshly fetched clips reproduced the published error rates exactly, so the difference below comes
from the library and its runtime, not from clips or scoring. Single thread, same weights.

| Model q8, CPU | DE WER 3.7.2 | DE WER 4.3.2 | EN WER 3.7.2 | EN WER 4.3.2 |
|---|---:|---:|---:|---:|
| base | 22.7% | 18.1% | 7.9% | 7.2% |
| small | 15.1% | 16.2% | 3.2% | 3.2% |

With six short clips per language, a few words move these values by several points.

### Where WebGPU exists

From the [browser compatibility data](https://github.com/mdn/browser-compat-data/blob/main/api/GPU.json)
and the [implementation status](https://github.com/gpuweb/gpuweb/wiki/Implementation-Status),
read on 2026-12-29. API presence does not mean that a model fits or runs.

| Browser | WebGPU |
|---|---|
| Chrome, Edge on Windows (x86), macOS, ChromeOS | since 113 |
| Chrome on Linux | since 144 on Intel Gen12+, since 147 on NVIDIA with Wayland, otherwise behind a flag |
| Chrome on Windows ARM64 | behind a flag |
| Chrome on Android | since 121 on Android 12+ with ARM, Qualcomm or Intel graphics, since 139 on Android 16+ with Imagination |
| Safari on macOS, iOS, iPadOS | since 26 |
| Firefox on Windows | since 141 |
| Firefox on macOS | Apple silicon since 145 (macOS 26) or 147 (older macOS), not on Intel |
| Firefox on Linux, Android | not in releases |

The [runtime's own matrix](https://onnxruntime.ai/docs/get-started/with-javascript/web.html)
lists WebGPU for Chrome and Edge on Windows, macOS and Android, but not for Safari, Firefox or any
browser on iOS. Phones remain unmeasured.

### What the first use means for a user

- The model downloads once per browser profile and origin: about 1.5 minutes at 50 Mbit/s for
  large-v3-turbo q4f16 (566 MB), 4 minutes for its fp16 / q4 variant, 2.5 times as long at
  20 Mbit/s. On a metered connection this counts against the allowance.
- Later starts read the files from cache storage. The browser may evict them when disk space runs
  low, and a private window keeps nothing.
- The first transcription also builds the GPU programs. The page reports first and second pass
  separately for that reason.
- Browsers do not reveal free graphics memory. Only loading the model and transcribing something
  shows whether it fits, which is why the switch uses a warm-up clip and not the API check.
