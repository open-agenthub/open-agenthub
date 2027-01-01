// The real frontend with the design put in while it is served: no product file is changed.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const frontend = fileURLToPath(new URL('../../frontend', import.meta.url)), here = fileURLToPath(new URL('.', import.meta.url))
const load = async name => import(createRequire(frontend + '/package.json').resolve(name))
const vue = (await load('@vitejs/plugin-vue')).default
const b = process.env.VITE_SKILLS_VARIANT === 'b'
function put(code, from, to) { if (code.split(from).length !== 2) throw new Error(`not found once: ${from}`); return code.replace(from, () => to) }
const EDITS = {
  'src/components/SessionWorkspace.vue': code => {
    code = put(code, "import FilesPane from './FilesPane.vue'", `import FilesPane from './FilesPane.vue'\nimport FilesWithSkills from '/@fs${here}FilesWithSkills.vue'`)
    const pane = /<FilesPane v-if="filesOpened" v-show="view === 'files'"([\s\S]*?)\/>/
    if (!pane.test(code)) throw new Error('FilesPane not found')
    return code.replace(pane, (_, rest) => `<FilesWithSkills v-if="filesOpened" v-show="view === 'files'"><FilesPane${rest}/></FilesWithSkills>`)
  },
  ...(b && {
    'src/App.vue': code => {
      code = put(code, "import UsageView from './components/UsageView.vue'", `import UsageView from './components/UsageView.vue'\nimport SkillBrowser from '/@fs${here}SkillBrowser.vue'`)
      code = put(code, "{ key: 'routines', label: 'Routines' },", "{ key: 'routines', label: 'Routines' }, { key: 'skills', label: 'Skills' },")
      code = put(code, "page.value === 'usage' ? 'Usage & cost' :", "page.value === 'usage' ? 'Usage & cost' : page.value === 'skills' ? 'Skills' :")
      return put(code, '<UsageView v-else-if', `<SkillBrowser v-else-if="page === 'skills'" />\n        <UsageView v-else-if`)
    },
    'src/lib/routes.js': code => put(code, "usage: '/usage',", "usage: '/usage', skills: '/skills',"),
    'src/components/NavIcon.vue': code => put(code, "  usage: '", "  skills: 'M9 4.500C7.500 3.300 5.300 3 2.500 3v11c2.800 0 5 .3 6.500 1.500 1.500-1.200 3.700-1.500 6.500-1.500V3c-2.800 0-5 .3-6.500 1.500M9 4.500v11',\n  usage: '")
  })
}
export default {
  root: frontend, configFile: false, cacheDir: process.env.CACHE_DIR,
  plugins: [{ name: 'skills-design', enforce: 'pre', transform(code, id) { const key = Object.keys(EDITS).find(k => id === `${frontend}/${k}`); return key ? EDITS[key](code) : null } }, vue()],
  resolve: { alias: { vue: frontend + '/node_modules/vue' } },
  server: { port: 5173, strictPort: true, host: '127.0.0.1', fs: { allow: [frontend, here] }, proxy: { '/api': 'http://127.0.0.1:8080', '/ws': { target: 'ws://127.0.0.1:8080', ws: true } } }
}
