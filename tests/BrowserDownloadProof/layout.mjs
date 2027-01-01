import { mkdtemp, writeFile, rm, symlink, cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from '../../frontend/node_modules/vite/dist/node/index.js'
import vue from '../../frontend/node_modules/@vitejs/plugin-vue/dist/index.mjs'

const root = await mkdtemp(join(tmpdir(), 'download-layout-'))
await cp(resolve(process.argv[2] || 'frontend/src'), join(root, 'src'), { recursive: true })
await symlink(resolve('frontend/node_modules'), join(root, 'node_modules'))
await writeFile(join(root, 'index.html'), `<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browser downloads</title>
<div id="app" style="container:session-view / inline-size;display:flex;flex-direction:column"></div>
<script type="module" src="/fixture.js"></script>`)
await writeFile(join(root, 'display.js'), `export default class {
  constructor(host) {
    host.innerHTML = '<div style="background:white;color:#1c3045;height:100%;padding:6%"><b>Invoices</b><hr><p>January · Invoice 127</p><a href="#invoice">Download PDF</a></div>'
  }
  addEventListener(event, callback) { if (event === 'connect') queueMicrotask(callback) }
  disconnect() {}
}`)
await writeFile(join(root, 'fixture.js'), `import { createApp, h } from 'vue'
import EditSessionDialog from './src/components/EditSessionDialog.vue'
import { config } from './src/auth.js'
import SessionWorkspace from './src/components/SessionWorkspace.vue'
import Conversation from './src/components/workspace/ConversationTimeline.vue'
import SecretRequestCard from './src/components/SecretRequestCard.vue'
import BrowserSiteFields from './src/components/BrowserSiteFields.vue'
import './src/fonts.js'
import './src/theme.css'
import './src/style.css'
const params = new URLSearchParams(location.search)
document.documentElement.dataset.theme = params.get('theme') || 'light'
const rows = [{ state:'complete', name:'invoice-127.pdf', size:36864, site:'https://example.com', fileId:'one', transferId:'first' }]
if (params.has('navigation')) rows.splice(0,1,
  { transferId:'page', state:'failed', reason:'download_not_started' })
if (params.has('errors')) rows.splice(0,1,
  { transferId:'large', state:'failed', reason:'too_large', name:'invoice.zip', limitBytes:52428800 },
  { transferId:'generated', state:'failed', reason:'page_generated_file' })
let sites = []
let uploads = params.has('upload') ? [{id:'selection',canAllowSite:true,state:'pending',site:'https://example.com',
  label:'Attach documents',items:[{name:'invoice-127.pdf',fileId:'one',size:36864},{name:'totals.csv',size:640}]}] : []
window.fetch = async (url, opts = {}) => {
  if (params.has('routine') && opts.method === 'PATCH')
    return Response.json({ code:'upload_sites_changed', sites:['https://reports.example.com'] }, {status:409})
  if (String(url).includes('/browser-uploads')) {
    if (opts.method === 'POST') {
      if (String(url).endsWith('/site')) {
        sites = [{id:'grant', site:uploads[0].site}]
        uploads = [{...uploads[0], state:'uploaded', byPermission:true}]
      } else uploads = []
      return new Response(null,{status:204})
    }
    if (opts.method === 'DELETE') { sites = []; return new Response(null,{status:204}) }
    return Response.json(String(url).includes('includeSites=true') ? { uploads, sites } : uploads)
  }
  if (String(url).includes('/secret-requests/history')) return Response.json([{ id:'order', sessionId:'demo',
    name:'portal', delivery:'browser', site:'https://example.com', status:'pending', canAnswer:true }])
  if (String(url).includes('/downloads')) {
    if (opts.method === 'POST') {
      if (params.has('return')) return Response.json({ error: 'download_busy' })
      rows.unshift({ state:'armed', transferId:'next', viewer:true })
      return Response.json({ value:{transferId:'next'} })
    }
    if (opts.method === 'DELETE') {
      rows.shift()
      return Response.json({ value:{cancelled:true} })
    }
    return Response.json(rows)
  }
  return Response.json((String(url).endsWith('/files') || String(url).endsWith('/secrets')) ? [] : {})
}
const session = { id:'demo', title:'Invoices', mode:'Interactive', phase:'Running', browser:{phase:'Running'} }
const items = [{role:'user',text:'Save the January invoice.',index:0}, {role:'assistant',text:'I found invoice 127.',index:1}]
config.scheduledBrowserEnabled = true
const routine = { ...session, mode:'Scheduled', phase:'Scheduled', agent:'Claude', authMode:'Subscription',
  policy:{allowedTools:[],allowedMcpTools:[],allowedCommands:[]}, repos:[], cpu:'500m',memory:'1Gi',
  schedule:'0 6 * * *', prompt:'Send the weekly report', autoApprove:true, scheduledBrowser:true,
  routineUploadSites:['https://example.com'] }
createApp({ render: () => params.has('routine') ? h(EditSessionDialog,{ session:routine, projects:[] })
  : params.has('grant')
  ? h('main',{style:'max-width:560px;margin:0 auto;padding:16px'},[h('h2','Browser access'),h(BrowserSiteFields,{id:'demo',sites:'https://example.com'})])
  : params.has('request') ? h('main',{style:'max-width:560px;height:100%;margin:0 auto'},[h(SecretRequestCard,{session})])
  : h(SessionWorkspace,{session,canWrite:true,working:true},{default:()=>h(Conversation,{sessionId:'demo',items})})
}).mount('#app')`)
const server = await createServer({ root, configFile: false, plugins: [vue()],
  resolve: { alias: { '@novnc/novnc': join(root, 'display.js') } },
  server: { host: process.env.HOST || '127.0.0.1', port: 5173, strictPort: true, fs: { allow: [root, resolve('frontend/node_modules')] } }
})
await server.listen()
process.on('SIGTERM', async () => { await server.close(); await rm(root,{recursive:true,force:true}); process.exit() })
console.log('Listening on 5173')
