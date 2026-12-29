# Native browser speech proof

Use a disposable local installation with development auth, the real backend,
database and cluster API. Do not run against a live hub. Set
`dictation.browserSpeechRecognition=true`, leave the endpoint empty and build
the frontend. Serve it through frontend/nginx.conf. Route HTTPS on loopback
port 8443 as in the rendered chart Ingress, with /api and /ws going directly
to the backend and / to the frontend. A local test certificate is sufficient.
Create two interactive sessions titled `Dictation terminal` and `Dictation chat`
with the corresponding uiMode. Pending sessions suffice to edit drafts.

Install browser-runtime dependencies and its browser as in ../VoiceInputProof.
Run `node tests/BrowserSpeechProof/check.mjs`, optionally setting CHROME to
a full browser executable. Set BASELINE=1 for the original build. Only run
where synthetic audio may reach the browser's speech service. The browser
generates test audio. The script observes native events without supplying
results. A test tone is not a spoken phrase. Check the event trace and
visible composer text alongside the capture and policy checks.

Use a full browser executable for the capture assertions. Some headless shells
expose the API but never start. Set WAV to an absolute path to a synthetic
spoken PCM WAV with leading silence to exercise speech detection. A real
service may return no text even after speech starts.

Run `node tests/BrowserSpeechProof/access.mjs` with the same CHROME setting
to vary role metadata, deny site access, apply a restrictive response header
and exercise an insecure origin routed back to the local deployment. This
checks rendering, not authorization.

Set SHOTS to an existing output directory outside the checkout and run
`node tests/BrowserSpeechProof/layout.mjs` on each build (BASELINE=1 only
on the old build). It measures visible controls, verifies keyboard focus and
saves screenshots in each theme. Keep these files outside version control.

## Browser speech proof (#828)

Use an empty ~/stt on Linux with Node 26, Python 3, Chromium dependencies and
ffmpeg at ~/stt/ffmpeg. Copy run.mjs and score.py there. From that directory,
set PROOF to the absolute path of tests/SpeechToTextProof. Use a virtualenv.

```sh
pip install jiwer==4.0.0
mkdir -p data
for step in fetch pick pick2 encode; do python "$PROOF/$step.py" || exit 1; done
npm install --ignore-scripts playwright@1.66.1
npx playwright install chromium --only-shell
```

Stage upstream assets in this scratch directory before benchmarking. No service
or credentials required. Use the browser dist of Transformers.js 3.7.2
(copy transformers.min.js and ort-wasm-simd-threaded.jsep.{mjs,wasm}).
Use main.js from the whisper.cpp browser demo at whisper.ggerganov.com
(SHA256 156774eecbbc01f2608862909e240055686d414a95f48f21e31f4151ef2422d7).
Its embedded binary requires UTF-8 script decoding.

Set GGML to the model hub resolve/main URL of ggerganov/whisper.cpp and
ONNX to the model hub URL prefix ending in /Xenova/whisper (without a dash).
Use the multilingual exports only.

```sh
set -e
for model in tiny base small; do
  mkdir -p "$model/onnx"
  curl -fsSL "$GGML/ggml-$model.bin" -o "$model.bin"
  for file in config.json tokenizer.json tokenizer_config.json generation_config.json preprocessor_config.json onnx/decoder_model_merged_quantized.onnx onnx/encoder_model_quantized.onnx; do
    curl -fsSL "$ONNX-$model/resolve/main/$file" -o "$model/$file"
  done
  if [ "$model" = small ]; then
    timeout 1000 node run.mjs js small 1 > jssmall.log
    timeout 1000 node run.mjs cpp small > cppsmall.log
    continue
  fi
  for engine in cpp js; do
    timeout 400 node run.mjs "$engine" "$model" > "$engine$model.log"
  done
done
timeout 400 node run.mjs js base 1 > single.log
python score.py cpptiny.log jstiny.log cppbase.log jsbase.log single.log jssmall.log cppsmall.log
```

Output columns are seconds for 5/10/20 s then German and English WER.
Cold and cached lines contain milliseconds and resource tuples (URL, encoded bytes,
transfer bytes). Sum encoded bytes only for nonzero transfers. Renderer VmHWM
is in KiB. Keep logs, recordings, packages and weights outside the repository.

For the measured snapshots replace main in the download URLs with
5359861c739e955e79d9a303bcbc70fb988958b1 (GGML),
5332fcc35e32a33b86612b9a57a89be7906102b1 (ONNX tiny),
64da57285918e20ea79ea5c88eed7197933abaa8 (ONNX base) and
2d67713f236afa48a18992566e7647f6ca848e13 (ONNX small).
Check data/sel.json for source row pairs in increasing duration bucket order.
German pairs were phone 80/84, read 26/102 and 120/121.
English pairs were 70/2, 88/16 and 85/113.

For profiling, compare loaded, first and complete snapshots. Runtime.getHeapUsage
reports bytes including a separate backingStorageSize field. Values following
the object are byte lengths of live WebAssembly.Memory buffers observed via
the page constructor. Weak references may expire and do not see worker-only
allocations. Use complete VmHWM for the peak, not the sum of snapshots.
