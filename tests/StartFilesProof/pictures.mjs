import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from '../../frontend/node_modules/vite/dist/node/index.js'
import vue from '../../frontend/node_modules/@vitejs/plugin-vue/dist/index.mjs'

const [width, out, baseline = '436db3cf027c58d24d54a371de390b5aeb51467a'] = process.argv.slice(2)
if (!['390', '1440'].includes(width) || !out || !process.env.CHROMIUM)
  throw new Error('Set CHROMIUM and supply a width and output directory.')
const scratch = await mkdtemp(join(tmpdir(), 'start-files-'))
try {
  // Use the same dependencies and empty local API for both snapshots.
  const revision = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', baseline + '^{commit}'], { encoding: 'utf8' }).trim()
  const archive = join(scratch, 'page.tar')
  execFileSync('git', ['archive', '-o', archive, revision, 'frontend/src', 'frontend/public', 'frontend/index.html'])
  execFileSync('tar', ['-xf', archive, '-C', scratch])
  await symlink(resolve('frontend/node_modules'), join(scratch, 'frontend/node_modules'))
  for (const stage of ['before', 'after']) {
    const root = stage === 'before' ? join(scratch, 'frontend') : resolve('frontend')
    const server = await createServer({ configFile: false, root, plugins: [vue()],
      server: { host: '127.0.0.1', port: 5173, strictPort: true } })
    try {
      await server.listen()
      const { spawn } = await import('node:child_process')
      await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['tests/StartFilesProof/page.cjs', stage, out, width],
          { stdio: 'inherit', env: { ...process.env, UI: 'http://127.0.0.1:5173' } })
        child.once('error', reject)
        child.once('exit', code => code === 0 ? resolve() : reject(new Error('Browser proof failed')))
      })
    } finally { await server.close() }
  }
} finally { await rm(scratch, { recursive: true, force: true }) }
