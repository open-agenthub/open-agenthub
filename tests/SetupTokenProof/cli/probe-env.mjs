// As an MCP server or a hook: which names of the environment hold the token.
import fs from 'node:fs'; const [kind, out] = process.argv.slice(2)
fs.appendFileSync(out, kind + ': ' + (Object.entries(process.env).filter(([, v]) => /SETUPSETUP/.test(v)).map(([k]) => k).join(' ') || 'none') + '\n')
if (kind === 'mcp') { process.stdin.resume(); setTimeout(() => process.exit(0), 8000) }
