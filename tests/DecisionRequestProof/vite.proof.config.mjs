// The app's own Vite config with /api sent to the proof host on 8081 (a session pod already runs
// its own server on 8080, the port vite.config.js proxies to).
import { fileURLToPath } from 'node:url'
import base from '../../frontend/vite.config.js'

const config = base({ mode: 'development' })
config.root = fileURLToPath(new URL('../../frontend', import.meta.url))
config.server.proxy = { '/api': { target: process.env.HOST || 'http://127.0.0.1:8081', changeOrigin: true } }
export default config
