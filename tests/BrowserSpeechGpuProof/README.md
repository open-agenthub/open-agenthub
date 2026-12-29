# Speech model test page for a real GPU (#828)

Session pods have no WebGPU adapter, so the larger multilingual Whisper models have to be
measured on somebody's own computer. This directory builds one HTML file for that.

## Running the test (no technical knowledge needed)

1. Save `speech-model-test.html` on a computer with Windows or macOS and a current Chrome or Edge.
2. Double-click the file. If another browser opens, right-click the file, choose "Open with" and
   pick Chrome or Edge. Do not use a private window: it allows less storage.
3. Section 1 shows the graphics card. Section 2 shows how much will be downloaded. Close other
   heavy programs, plug in the charger, and press **Run test**. Keep the tab in front.
4. If you like, record a sentence in section 4 and press **Transcribe recording**.
5. For the automatic choice, select **Automatic** and press **Run test** again. This replaces the
   results on the page, so copy the first ones before.
6. Press **Copy results** and paste the text into a message.
7. **Delete downloaded models** frees the disk space again.

The page needs no installation and no server. It connects only to the model host
(huggingface.co and its download servers), which a content security policy in the page enforces.
Recordings and results stay in the tab. The text of your own recording is left out of the copied
results unless you tick the box.

## What it measures

Model start with and without download, each #651 clip twice (the first pass includes building
the GPU programs), word error rate as in `../BrowserSpeechProof/score.py`, WASM memory, and the
bytes the runtime requested as GPU buffers. Browsers do not report GPU memory, so the total
including driver and browser is only visible in the browser's own task manager.

**Automatic** follows the owner's decision: the larger model counts as usable only when an adapter
exists, its features and limits suffice, the model loads and a warm-up clip gives text. Anything
else, including a lost device later on, switches to base on the CPU, and the page says why.

## Building

```sh
# Clips as in ../BrowserSpeechProof/README.md, then in a scratch directory:
npm install --ignore-scripts @huggingface/transformers@4.3.2
node build.mjs ~/stt/clips node_modules speech-model-test.html
```

The build reads the file sizes of the pinned revisions in `models.json` from the model host.
The result contains the clips, so it is not committed.

## Checking the page itself

Copy the scripts next to an installed `playwright@1.66.1`.

| Script | Purpose |
|---|---|
| `run.mjs PAGE PROFILE base-cpu` | Full run on the CPU |
| `run.mjs PAGE PROFILE base-gpu-q4 gpu=software clips=en-5-0 passes=1` | WebGPU path on the software adapter, about a minute per clip |
| `run.mjs PAGE PROFILE auto:turbo-gpu` | Automatic mode without an adapter |
| `... auto:small-gpu gpu=software trust=1` | Adapter without half-float support |
| `... auto:small-gpu-q4 gpu=software trust=1 fail=whisper-small.*decoder` | Failed download |
| `... auto:base-gpu-q4 gpu=software trust=1 crash=warm` or `crash=clip` | GPU process killed during warm-up or during use |
| `buffers.mjs PAGE PROFILE KEYS` | Largest GPU buffer per variant, source of `buffers.json` |
| `stop.mjs PAGE PROFILE` | Stop at different moments never leaves the page stuck |
| `voice.mjs PAGE PROFILE SPEECH.wav` | Microphone path with a fake device, copied text |

`trust=1` hides that the adapter is software, because Automatic refuses those.
