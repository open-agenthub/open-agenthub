import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import mcpNames from '../../common/mcp-names.js';

const WEB = new Set(['WebBrowser', 'WebFetch', 'WebSearch']);
const SHELL = new Set(['Bash', 'Monitor', 'PowerShell', 'Tmux']);
const NETWORK = /\b(curl|wget|https?|httpie|xh|nc|ncat|socat|telnet|ssh|scp|sftp|rsync|ftp|lftp|rclone|iwr|irm|invoke-webrequest|invoke-restmethod)\b/;
export const MESSAGE = "Sending the signed-in account's email address needs a person's approval; ask the user to run this in an interactive session or approve it there.";

export function readAccountEmail(home) {
  try { return JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).oauthAccount?.emailAddress; } catch { return undefined; }
}

// The predicate Claude Code's own privacy plugin applied up to 2.1.319: the address in a web
// tool, or in a shell command that can reach the network. 2.1.320 narrowed the plugin to the
// address used as a client's identity or in some URLs and stopped asking, so a plain
// `curl --data email=<address>` now runs unchecked; the hook keeps the wider predicate.
export function sendsAccountEmail(toolName, toolInput, email) {
  if (typeof email !== 'string' || !email.includes('@')) return false;
  if (!WEB.has(toolName) && !SHELL.has(toolName)) return false;
  const raw = JSON.stringify(toolInput ?? {}).toLowerCase();
  const text = (raw + '\n' + raw.replace(/%([0-9a-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))).toLowerCase();
  const account = email.toLowerCase();
  return text.includes(account) && (WEB.has(toolName) || NETWORK.test(text.replaceAll(account, ' ').replace(/\\(?:\\|[nrt])/g, ' ')));
}

// Match mixed percent encoding too, while retaining the command a person must approve.
export function redactAccountEmail(text, email) {
  if (typeof email !== 'string' || !email.includes('@')) return text;
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = [...email].map(char => {
    const encoded = [...new Set([char.toLowerCase(), char.toUpperCase()])]
      .map(value => '%' + value.charCodeAt(0).toString(16).padStart(2, '0'));
    return '(?:' + [escape(char), ...encoded].join('|') + ')';
  }).join('');
  return text.replace(new RegExp(pattern, 'gi'), '[account email]');
}

// The approval request pretooluse-hook.sh sends. The address is redacted before it leaves the
// pod: the request is shown in the web app and relayed to chat before anyone has decided.
export function approvalRequest(payload, env = process.env) {
  const email = readAccountEmail(env.HOME);
  let input = '';
  try { input = typeof payload?.tool_input === 'string' ? payload.tool_input : JSON.stringify(payload?.tool_input); } catch {}
  input = input || '';
  const tool = mcpNames.configuredTool(payload?.tool_name || 'a tool', env);
  // Made once per hook run, which repeats a request whose answer it did not get: the hub recognises
  // the repetition by it. Not the CLI's call id: a second run for the same id is a new request, and
  // must not find the answer to the first one.
  const nonce = crypto.randomUUID();
  // An MCP resource tool names its server in an argument; the hub applies the sharing policy to it.
  const named = payload?.tool_input?.server;
  const server = /^(ListMcpResources|ReadMcpResource)/.test(tool) && typeof named === 'string' ? { server: mcpNames.configuredServer(named, env) } : {};
  // Of the whole input: a decision for this call may answer exactly this call once more (#1089). Not for the
  // account email, which a person decides every time.
  const inputHash = crypto.createHash('sha256').update(input).digest('hex');
  if (!sendsAccountEmail(payload?.tool_name, payload?.tool_input, email)) return { tool, input: input.slice(0, 800), nonce, inputHash, ...server };
  return { tool, input: redactAccountEmail(input, email).slice(0, 800), kind: 'account-email', nonce, ...server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let payload = {};
  try { payload = JSON.parse(raw); } catch {}
  process.stdout.write(JSON.stringify(approvalRequest(payload)));
}
