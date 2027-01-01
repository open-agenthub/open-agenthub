// Messages between agents through the real hub, a real API server and PostgreSQL. See README.md.
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { HUB = 'http://127.0.0.1:8080', WEBHOOK_PORT = '8699', RUNTIME, OUTAGE, COUNT = '200' } = process.env;
const VALUE = 'proof-value-0123456789', OTHER = 'other-value-9876543210';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// PGHOST, PGDATABASE and the like, and KUBECONFIG, say where.
const sql = query => execFileSync('psql', ['-qAt', '-c', query], { encoding: 'utf8' }).trim();
const known = id => { if (!/^[a-z0-9-]+$/.test(id)) throw new Error('not an id of a session'); return id; };
let failed = 0;
const check = (ok, what, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail && ` | ${detail}`}`); };

const call = async (method, url, body, headers = {}) => {
  const response = await fetch(HUB + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
};
const notices = [];
const webhook = http.createServer(async (request, response) => {
  let text = ''; for await (const chunk of request) text += chunk;
  notices.push(JSON.parse(text)); response.end();
}).listen(Number(WEBHOOK_PORT), '127.0.0.1');

const secret = async (name, value) => {
  const made = await call('POST', '/api/secrets', { name, delivery: 'env', value });
  if (made.status >= 300) throw new Error(`secret: ${made.status} ${JSON.stringify(made.body)}`);
  return made.body.id;
};
const session = async (title, secretIds) => {
  const made = await call('POST', '/api/sessions', { title, mode: 'Interactive', agent: 'Claude', authMode: 'ApiKey', projectId, secretIds });
  if (!made.body?.id) throw new Error(`session: ${made.status} ${JSON.stringify(made.body)}`);
  const token = sql(`select callback_token from sessions where id='${known(made.body.id)}'`);
  return { id: made.body.id, token };
};
const run = Date.now().toString(36).toUpperCase();
const names = [`DEPLOY_${run}`, `RECEIVER_${run}`];
const ids = [await secret(names[0], VALUE), await secret(names[1], OTHER)];
const projectId = (await call('POST', '/api/projects', { name: `Proof ${run}`, secretIds: ids })).body.id;
const sender = await session('Sender', [ids[0]]), receiver = await session('Receiver', [ids[1]]);
const send = body => call('POST', `/internal/sessions/${sender.id}/messages`, { to: receiver.id, body }, { 'X-Agent-Token': sender.token });
const stored = async () => (await call('GET', `/api/sessions/${receiver.id}/messages`)).body;

// The tool of the agent, as the session runs it.
const load = file => import(pathToFileURL(path.join(RUNTIME, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client', file)).href);
const [{ Client }, { StdioClientTransport }] = [await load('index.js'), await load('stdio.js')];
const client = new Client({ name: 'proof', version: '1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(RUNTIME, 'sessions/server.mjs')], stderr: 'ignore',
  env: { PATH: process.env.PATH, AGENTHUB_SESSION_ID: sender.id, AGENTHUB_CALLBACK_TOKEN: sender.token, AGENTHUB_CALLBACK_URL: `${HUB}/internal/sessions/${sender.id}` } }));
const tool = async message => { const r = await client.callTool({ name: 'agent_send', arguments: { to: receiver.id, message } }); return { isError: !!r.isError, text: r.content[0].text }; };

const answer = await tool(`Deploy with ${VALUE} please.`);
await sleep(300);
const [row] = await stored();
check(row?.body === `Deploy with [secret:${names[0]}] please.`, 'the stored message has the name', row?.body);
check(/1 secret value was replaced by its name: DEPLOY_/.test(answer.text), 'the tool says so', answer.text);
check(notices.some(n => n.event === 'agent-message' && n.message.includes(`[secret:${names[0]}]`)) && !JSON.stringify(notices).includes(VALUE), 'the notice has the name');
const person = await call('POST', `/api/sessions/${receiver.id}/messages`, { body: `From me: ${VALUE}` });
check(person.status === 200 && (await stored()).some(m => m.body === `From me: ${VALUE}`), 'a message of a person stays as written');
const inbox = await call('GET', `/internal/sessions/${receiver.id}/messages`, undefined, { 'X-Agent-Token': receiver.token });
check(inbox.body.messages?.[0]?.body === row?.body, 'the receiving agent gets the same text', inbox.body.messages?.[0]?.body);

const created = await client.callTool({ name: 'session_create', arguments: { title: `Child ${VALUE}`, prompt: `Deploy with ${VALUE}.`, secretIds: 'none', autoApprove: false } });
const child = JSON.parse(created.content[0].text);
const kept = child.id && (await call('GET', `/api/sessions/${child.id}`)).body;
check(kept?.title === `Child [secret:${names[0]}]` && kept?.prompt === `Deploy with [secret:${names[0]}].`, 'a session started by the agent has the name in its title and prompt', `${kept?.title} / ${kept?.prompt}`);
check(/1 secret value was replaced/.test(child.note), 'session_create says so', child.note);

const times = [];
for (let i = 0; i < Number(COUNT); i++) { const at = performance.now(); await send(`Message ${i} with ${VALUE}`); times.push(performance.now() - at); }
times.sort((a, b) => a - b);
console.log(`time of a send, ${COUNT} in a row: median ${times[times.length >> 1].toFixed(1)} ms, p95 ${times[Math.floor(times.length * .95)].toFixed(1)} ms`);

if (OUTAGE) {
  const mayReadSecrets = yes => execFileSync('kubectl', yes
    ? ['create', 'clusterrolebinding', 'hub-secrets', '--clusterrole=hub-secrets', '--serviceaccount=default:hub']
    : ['delete', 'clusterrolebinding', 'hub-secrets']);
  const count = () => Number(sql(`select count(*) from session_messages where to_session_id='${known(receiver.id)}'`));
  // The notice of the last message above can arrive after its answer.
  await sleep(1000);
  const before = count(), noticed = notices.length;
  let refused;
  mayReadSecrets(false);
  try { await sleep(1500); refused = await tool(`During the outage ${VALUE}`); } finally { mayReadSecrets(true); }
  check(refused.isError && /the message was not sent.*half a minute/s.test(refused.text), 'without the secrets the message is refused', refused.text);
  const events = notices.slice(noticed).map(n => n.event);
  check(count() === before && !events.includes('agent-message'), 'nothing is kept or announced', `${count() - before} new rows, notices: ${JSON.stringify(notices.slice(noticed).map(n => [n.event, n.message]))}, before: ${noticed}`);
  const sessions = () => Number(sql('select count(*) from sessions')), had = sessions();
  // The binding is back after the refusals, so this needs a second outage.
  mayReadSecrets(false);
  let notCreated;
  try { await sleep(1500); notCreated = (await client.callTool({ name: 'session_create', arguments: { title: 'x', prompt: VALUE } })).content[0].text; } finally { mayReadSecrets(true); }
  check(/no session was created.*half a minute/s.test(notCreated) && sessions() === had, 'without the secrets no session is created', notCreated);
  await sleep(1500);
  const again = await tool(`During the outage ${VALUE}`);
  check(!again.isError && count() === before + 1, 'the same message arrives afterwards');
}
for (const id of [child.id, sender.id, receiver.id].filter(Boolean)) await call('DELETE', `/api/sessions/${id}`);
await call('DELETE', `/api/projects/${projectId}`);
for (const id of ids) await call('DELETE', `/api/secrets/${id}`);
await client.close(); webhook.close();
console.log(failed ? `${failed} FAILED` : 'all ok');
process.exit(failed ? 1 : 0);
