import fs from 'node:fs'; import { T, home, run, clear, setMode, dir, here, filesWith } from './lib.mjs'
await setMode()
const V = { CLAUDE_CODE_OAUTH_TOKEN: T.SETUP }, file = { claudeAiOauth: { accessToken: T.SETUP, expiresAt: Date.now() + 9e9, scopes: ['user:inference'] } }
fs.writeFileSync(dir + 'fd-x', T.SETUP)
for (const [name, f, more, fd] of [['variable', null, V], ['variable, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1', null, { ...V, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }], ['descriptor', null, { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' }, 1], ['login file', file, {}]]) {
  const d = home('exp-' + name.replace(/\W+/g, '-'), f), out = d + '/probe.txt'
  fs.writeFileSync(d + '/mcp.json', JSON.stringify({ mcpServers: { probe: { command: process.execPath, args: [here + 'probe-env.mjs', 'mcp', out] } } }))
  const hook = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${process.execPath} ${here}probe-env.mjs hook ${out}` }] }] } }
  const r = await run(d, more, ['-p', 'RUNTOOL', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', '--mcp-config', d + '/mcp.json', '--settings', JSON.stringify(hook)], fd ? { stdio: ['ignore', 'pipe', 'pipe', fs.openSync(dir + 'fd-x', 'r')] } : {})
  const res = r.out.split('\n').map(l => { try { return JSON.parse(l) } catch { return {} } }).find(l => l.type === 'user' && JSON.stringify(l).includes('tool_result'))
  console.log('== ' + name + ' (exit ' + r.code + ')\n' + String(res?.message?.content?.[0]?.content || r.err || 'no tool result').slice(0, 700) + '\n' + (fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : 'no probe'))
  console.log('token in files after the run:', filesWith(d, T.SETUP).join(', ') || 'none')
}
