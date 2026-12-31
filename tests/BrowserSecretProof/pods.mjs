// The kubelet's part: runs each session and browser pod the hub creates in the rig's API server. A session pod is the
// runtime's real entrypoint with the env of the pod spec; only the paths an image provides are moved into a scratch
// directory, /secrets included, because this machine may have a login of its own there.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

const { REPO, KUBECTL = 'kubectl', KUBECONFIG_ADMIN, RIG, CHROME, CLAUDE_BIN_DIR, CODEX_BIN_DIR } = process.env
export const kubectl = (...args) => execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, '-n', 'agenthub-sessions', ...args], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
const get = (...args) => { try { return JSON.parse(kubectl('get', ...args, '-o', 'json')) } catch { return null } }
const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|CODEX|AGENTHUB|ANTHROPIC|OPENAI|OTEL|S3|NODE_OPTIONS|MCP|DISABLE)/.test(name)))
own.NODE_OPTIONS = '--max-old-space-size=1024'

const fieldOf = (pod, at) => {
  const label = /^metadata\.labels\['(.+)'\]$/.exec(at)
  return at === 'status.podIP' ? '127.0.0.1' : label ? pod.metadata.labels[label[1]] : at.split('.').reduce((value, key) => value?.[key], pod)
}
function envOf(pod, container) {
  const env = {}
  for (const entry of container.env || []) {
    if (entry.value !== undefined) env[entry.name] = entry.value
    else if (entry.valueFrom?.secretKeyRef) {
      const value = get('secret', entry.valueFrom.secretKeyRef.name)?.data?.[entry.valueFrom.secretKeyRef.key]
      if (value !== undefined) env[entry.name] = Buffer.from(value, 'base64').toString()
    } else if (entry.valueFrom?.fieldRef) env[entry.name] = fieldOf(pod, entry.valueFrom.fieldRef.fieldPath) ?? ''
  }
  return env
}
const report = (name, ready) => kubectl('patch', 'pod', name, '--subresource=status', '--type=merge', '-p', JSON.stringify({ status: {
  phase: 'Running', podIP: '127.0.0.1', podIPs: [{ ip: '127.0.0.1' }], conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }] } }))

function startSession(pod, dir) {
  const agent = pod.spec.containers.find(container => container.name === 'agent'), env = envOf(pod, agent)
  const kind = /codex/.test(agent.image) ? 'codex' : 'claude', runtime = path.join(dir, 'runtime'), secrets = path.join(dir, 'secrets')
  fs.cpSync(path.join(REPO, 'agent-runtime'), runtime, { recursive: true, filter: source => path.basename(source) !== 'node_modules' })
  for (const file of ['server.js', 'package.json']) fs.copyFileSync(path.join(runtime, 'session-agent', file), path.join(runtime, file))
  fs.symlinkSync('/opt/session-agent/node_modules', path.join(runtime, 'node_modules'))
  for (const name of ['home', 'work', 'tmp', 'secrets/mcp']) fs.mkdirSync(path.join(dir, name), { recursive: true })
  for (const [name, value] of Object.entries(get('secret', `mcp-${pod.metadata.labels['agenthub.dev/session']}`)?.data || {})) fs.writeFileSync(path.join(secrets, 'mcp', name), Buffer.from(value, 'base64'))
  // Expand the runtime last because the scratch directory itself may live in /tmp.
  const moved = (text, start) => text.replace(new RegExp(`${start}/tmp/`, 'g'), `$1${dir}/tmp/`)
    .replace(new RegExp(`${start}/secrets/`, 'g'), `$1${secrets}/`).replaceAll('/opt/session-agent', runtime)
  const walk = at => fs.readdirSync(at, { withFileTypes: true }).forEach(entry => {
    const file = path.join(at, entry.name)
    if (entry.isDirectory()) walk(file)
    else if (entry.isFile() && /\.(sh|m?js)$/.test(entry.name)) {
      fs.writeFileSync(file, moved(fs.readFileSync(file, 'utf8'), '(["\'` =>])'))
      if (entry.name.endsWith('.sh')) fs.chmodSync(file, 0o755)
    }
  })
  walk(runtime)
  if (kind === 'codex') {
    // The image has these hooks in /etc/codex, where only root can write; without them unattended Codex refuses every MCP call.
    const hooks = fs.readFileSync(path.join(runtime, 'codex/requirements.toml'), 'utf8').replaceAll('/opt/session-agent', runtime)
    fs.writeFileSync(path.join(dir, 'hooks.toml'), hooks.slice(hooks.indexOf('[features]')).replace(/\[hooks\]\nmanaged_dir = .*\n/, ''))
    const entrypoint = path.join(runtime, 'codex/entrypoint.sh'), text = fs.readFileSync(entrypoint, 'utf8'), after = /^node .*session-prompt\.mjs.*$/m
    if (!after.test(text)) throw new Error('The Codex entrypoint has changed.')
    fs.writeFileSync(entrypoint, text.replace(after, line => `${line}\ncat "${dir}/hooks.toml" >> "$CODEX_HOME/config.toml"`))
  }
  execFileSync('git', ['init', '-q', path.join(dir, 'work')])
  for (const name of Object.keys(env)) env[name] = env[name].replaceAll('/home/agent', path.join(dir, 'home')).replace(/^\/workspace/, path.join(dir, 'work'))
  return spawn('bash', [path.join(runtime, kind, 'entrypoint.sh')], { cwd: path.join(dir, 'work'), stdio: ['ignore', 'pipe', 'pipe'], env: { ...own, ...env,
    HOME: path.join(dir, 'home'), AGENTHUB_WORKDIR: path.join(dir, 'work'), TERM: 'xterm-256color', TERMINATION_MESSAGE_PATH: path.join(dir, 'termination'),
    PATH: `${kind === 'codex' ? CODEX_BIN_DIR : CLAUDE_BIN_DIR}:${process.env.PATH}`, CLAUDE_CODE_ENABLE_TELEMETRY: '0' } })
}

function startBrowser(pod, dir) {
  const env = envOf(pod, pod.spec.containers[0])
  const chromium = spawn(CHROME, ['--remote-debugging-port=9223', `--user-data-dir=${path.join(RIG, 'profiles', pod.metadata.uid)}`, '--no-first-run', '--no-default-browser-check',
    '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--disable-sync', '--ignore-certificate-errors',
    '--host-resolver-rules=MAP signin.example 127.0.0.1:18443, MAP other.example 127.0.0.1:18443', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  const forward = net.createServer(from => { const to = net.connect(9223, '127.0.0.1'); from.pipe(to).pipe(from); from.on('error', () => to.destroy()); to.on('error', () => from.destroy()) }).listen(9222, '127.0.0.1')
  const supervisor = spawn(process.execPath, [path.join(REPO, 'browser-runtime/supervisor.mjs')], { env: { ...own, ...env, HOME: path.join(dir, 'home') }, stdio: ['ignore', 'pipe', 'pipe'] })
  chromium.stderr.on('data', chunk => fs.appendFileSync(path.join(dir, 'chromium.log'), chunk))
  supervisor.on('exit', () => { chromium.kill('SIGTERM'); forward.close() })
  return supervisor
}

/** Follows the pods until `stop`; `dirs` has the directory of each. */
export function followPods() {
  const pods = new Map(), dirs = {}
  let stopped = false
  const loop = (async () => {
    while (!stopped) {
      const live = get('pods')?.items
      for (const pod of live || []) {
        const { uid, name, labels } = pod.metadata
        if (pods.has(uid) || pod.metadata.deletionTimestamp) continue
        const dir = dirs[name] = path.join(RIG, 'pods', name)
        fs.mkdirSync(dir, { recursive: true })
        const isBrowser = labels['agenthub.dev/component'] === 'browser'
        report(name, !isBrowser)
        const child = isBrowser ? startBrowser(pod, dir) : startSession(pod, dir)
        // The pod's readiness probe.
        if (isBrowser) void (async () => {
          while (child.exitCode === null && !await fetch('http://127.0.0.1:6081/healthz').then(response => response.ok, () => false)) await new Promise(resolve => setTimeout(resolve, 200))
          if (child.exitCode === null) report(name, true)
        })().catch(() => { /* deleted meanwhile */ })
        for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => fs.appendFileSync(path.join(dir, 'container.log'), chunk))
        const entry = { name, child, exited: false }
        child.on('exit', code => {
          entry.exited = true
          fs.appendFileSync(path.join(dir, 'container.log'), `\n[exit ${code}]\n`)
          if (!entry.deleted) try { kubectl('patch', 'pod', name, '--subresource=status', '--type=merge', '-p', JSON.stringify({ status: { phase: code ? 'Failed' : 'Succeeded', conditions: [] } })) } catch { /* deleted meanwhile */ }
        })
        pods.set(uid, entry)
      }
      // The API server deletes an unscheduled pod at once; its process gets the signal a kubelet would send.
      if (live) for (const [uid, entry] of pods) if (!entry.deleted && !live.some(pod => pod.metadata.uid === uid)) { entry.deleted = true; entry.child.kill('SIGTERM') }
      await new Promise(resolve => setTimeout(resolve, 400))
    }
  })()
  return { dirs, exited: name => [...pods.values()].filter(entry => entry.name === name || entry.name.startsWith(`${name}-`)).every(entry => entry.exited),
    async stop() { stopped = true; await loop; for (const { child, exited } of pods.values()) if (!exited) child.kill('SIGTERM') } }
}
