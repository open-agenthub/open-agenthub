# Browser speech proof (#828)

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
for model in tiny base; do
  mkdir -p "$model/onnx"
  curl -fsSL "$GGML/ggml-$model.bin" -o "$model.bin"
  for file in config.json tokenizer.json tokenizer_config.json generation_config.json preprocessor_config.json onnx/decoder_model_merged_quantized.onnx onnx/encoder_model_quantized.onnx; do
    curl -fsSL "$ONNX-$model/resolve/main/$file" -o "$model/$file"
  done
  for engine in cpp js; do
    timeout 400 node run.mjs "$engine" "$model" > "$engine$model.log"
  done
done
timeout 400 node run.mjs js base 1 > single.log
python score.py cpptiny.log jstiny.log cppbase.log jsbase.log single.log
```

Output columns are seconds for 5/10/20 s then German and English WER.
Cold and cached lines contain milliseconds and resource tuples (URL, encoded bytes,
transfer bytes). Sum encoded bytes only for nonzero transfers. Renderer VmHWM
is in KiB. Keep logs, recordings, packages and weights outside the repository.
