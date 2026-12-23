// Turns record.cjs's screencast frames (sent only on change, each with its timestamp) into a
// constant-rate H.264 MP4: every frame is shown until the next one arrived, so the video's
// timing is the recording's wall time. Usage: node encode.mjs <out dir> <name> [ffmpeg]
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
const [dir, name, ffmpeg = 'ffmpeg'] = process.argv.slice(2)
const meta = JSON.parse(fs.readFileSync(path.join(dir, 'frames.json'), 'utf8'))
const f = meta.frames
// H.264 4:2:0 needs even sides; 693 CSS px at 2.769 is 1919 device px. Scaling 1919 to 1920
// alone leaves a 1920:1919 sample aspect ratio that some players and upload checks reject.
const even = n => Math.round(n / 2) * 2
const lines = ['ffconcat version 1.0']
for (let i = 0; i < f.length; i++) {
  const until = i + 1 < f.length ? f[i + 1].ts : meta.endTs
  lines.push(`file 'frames/${f[i].file}'`, `duration ${Math.max(0.001, until - f[i].ts).toFixed(4)}`)
}
// The concat demuxer ignores the last entry's duration unless the file is listed again.
lines.push(`file 'frames/${f.at(-1).file}'`)
fs.writeFileSync(path.join(dir, 'frames.ffconcat'), lines.join('\n') + '\n')
execFileSync(ffmpeg, ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'frames.ffconcat'),
  '-vf', `scale=${even(meta.width)}:${even(meta.height)},setsar=1,fps=30,format=yuv420p`,
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-profile:v', 'high', '-movflags', '+faststart', path.join(dir, `${name}.mp4`)], { stdio: 'inherit' })
console.log(`${name}.mp4 from ${f.length} frames, ${(meta.endTs - f[0].ts).toFixed(1)} s`)
