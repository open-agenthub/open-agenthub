// The real frontend on port 5173, its /api on port 8080, and one Chromium.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const frontend = fileURLToPath(new URL('../../frontend', import.meta.url))
export async function serveFrontend() {
  // Output off: without a terminal behind /ws each page prints a stack trace.
  const vite = spawn(process.execPath, [path.join(frontend, 'node_modules/vite/bin/vite.js'), '--port', '5173', '--strictPort', '--host', '127.0.0.1'], { cwd: frontend, stdio: 'ignore' })
  for (let i = 0; i < 100; i++) { try { await fetch('http://127.0.0.1:5173/'); return () => vite.kill() } catch { await new Promise(ok => setTimeout(ok, 200)) } }
  vite.kill(); throw new Error('the frontend did not start; run npm ci in frontend/ first')
}
export function openBrowser() {
  if (!process.env.CHROMIUM || !process.env.PLAYWRIGHT) { console.error('Set CHROMIUM and PLAYWRIGHT, see README.md.'); process.exit(2) }
  const { chromium } = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT), 'x.js'))('playwright-core')
  return chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
}
