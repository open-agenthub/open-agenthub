// Chat-relay half of the #613 part C proof. While a real CLI waits in decision_request (proof.mjs
// with ANSWER_BY=browser ANSWERER=… ANSWER_VIA=slack|telegram), people act in Telegram and Slack:
// RelayHost/ runs the real relays and the real TelegramUpdateService / SlackSocketModeService
// against in-process stand-ins, and this script injects the chat apps' updates and reads back what
// was posted. VIA=slack: a viewer and a stranger click and are refused, the collaborator's click
// answers, the Telegram copy closes. VIA=telegram: the owner presses the Telegram button, the Slack
// copy closes, and a late Slack click is told the request is closed.
//
//   HOST=http://127.0.0.1:8613 SESSION=s-claude VIA=slack HOST_LOG=<host output> node relay.mjs
import fs from 'node:fs';

const host = process.env.HOST || 'http://127.0.0.1:8613';
const session = process.env.SESSION || 's-claude';
const via = process.env.VIA || 'slack';
// ANSWER_TEXT: answer in own words instead of pressing the second option (#795): a reply to the
// Telegram prompt; in Slack the modal, or a reply in the prompt's own thread when the host runs with
// SLACK_THREAD=0. A plain reply in the session's Slack thread must stay input for the agent.
const typed = process.env.ANSWER_TEXT;
const expected = typed || 'Wait until Monday';
const line = typed ? `Answered in their own words: ${typed}` : 'Decided: Wait until Monday';
const checks = [];
const check = (ok, what, detail) => { checks.push({ ok: !!ok, what }); console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async (user, url) => (await fetch(`${host}${url}`, { headers: { 'X-Proof-User': user } })).json();
const calls = async () => (await (await fetch(`${host}/__relay/calls`)).json()).map(c => ({ ...c, json: JSON.parse(c.body || '{}') }));
const post = (url, body) => fetch(`${host}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

let decision;
for (let i = 0; i < 120 && !decision; i++) {
  decision = (await api('alice', '/api/decisions')).find(d => d.sessionId === session && d.status === 'pending');
  if (!decision) await sleep(1000);
}
check(decision, 'the CLI\'s decision request is open', decision?.id);
const id = decision.id;

// What the relays posted.
let tgPrompt, slackPrompt;
for (let i = 0; i < 40 && !(tgPrompt && slackPrompt); i++) {
  const all = await calls();
  tgPrompt = all.find(c => c.platform === 'telegram' && c.method === 'sendMessage' && JSON.stringify(c.json.reply_markup ?? {}).includes(`dec:1:${id}`));
  slackPrompt = all.find(c => c.platform === 'slack' && c.method === 'chat.postMessage' && c.body.includes(`dec:0:${id}`));
  if (!(tgPrompt && slackPrompt)) await sleep(250);
}
check(tgPrompt && tgPrompt.json.text.includes('Decision needed: Deploy release 2.4 to production now?')
  && tgPrompt.json.text.includes('cannot be rolled back') && tgPrompt.json.text.includes('Reply to this message'),
  'Telegram got the question, context, numbered options as buttons and the reply hint');
check(slackPrompt && slackPrompt.body.includes(`dec:text:${id}`) && slackPrompt.body.includes(slackPrompt.json.thread_ts ? 'use the button. Replies in this thread go to the agent' : 'Reply to this message in its thread'),
  `Slack got the question ${slackPrompt?.json.thread_ts ? 'in the session thread' : 'as a message of its own'}, with option buttons, the own-words button and how to answer in own words`);
const stored = (await api('alice', `/api/decisions/${id}`));
check(stored.status === 'pending', 'both copies are open while nobody has answered');
// proof.mjs looks for the open request once a second; answered sooner, it never sees one.
await sleep(2500);
// How often the host tried to type into a session (there is no pod, so it logs the attempt).
const typedInto = () => process.env.HOST_LOG ? fs.readFileSync(process.env.HOST_LOG, 'utf8').split('terminal input for').length - 1 : 0;
let terminal = typedInto();

const click = (user, action) => post('/__slack/envelope', {
  type: 'block_actions', trigger_id: 'trigger-proof', user: { id: user, username: user.toLowerCase() },
  container: { type: 'message', channel_id: slackPrompt.json.channel, message_ts: '1700000099.000001', thread_ts: slackPrompt.json.thread_ts },
  actions: [{ action_id: action }]
});

const say = (user, text) => post('/__slack/envelope', { event: {
  type: 'message', user, text, channel: slackPrompt.json.channel, ts: `17000002${Date.now() % 100}.000001`, thread_ts: slackPrompt.json.thread_ts ?? ownThread
} });
const submit = (user, text) => post('/__slack/envelope', {
  type: 'view_submission', user: { id: user },
  view: { callback_id: 'decision_text', private_metadata: id, state: { values: { answer: { text: { type: 'plain_text_input', value: text } } } } }
});
const ownThread = slackPrompt.json.thread_ts ? null : await promptMessageId('slack');
const answerSlack = ownThread ? say : submit;

// Only what the relays post from here on counts: the stand-ins keep every earlier run's calls.
let mark = (await calls()).length;
if (typed && via === 'slack' && !ownThread) {
  await say('U_ALICE', 'show me the logs');
  check((await api('alice', `/api/decisions/${id}`)).status === 'pending', 'a plain reply in the session thread does not answer the decision');
  if (process.env.HOST_LOG) check(typedInto() > terminal, 'it goes to the session\'s terminal');
  terminal = typedInto();
  mark = (await calls()).length;
}
if (via === 'slack') {
  for (const user of ['U_VICTOR', 'U_MALLORY']) await (typed ? answerSlack(user, 'yes, go ahead') : click(user, `dec:0:${id}`));
  check((await api('alice', `/api/decisions/${id}`)).status === 'pending', 'a viewer\'s and a stranger\'s Slack ' + (typed ? 'replies' : 'clicks') + ' answer nothing');
  const refusals = (await calls()).slice(mark).filter(c => c.method === 'chat.postEphemeral');
  // SlackSenderGate tells each refused sender once per session (in memory), so a second run on
  // the same host sends no new notice: at most one each, and never in public.
  check(refusals.length <= 2 && refusals.every(c => /owner/.test(c.json.text)) && !(await calls()).slice(mark).some(c => c.method === 'chat.postMessage'),
    'each is told at most once, privately, that only the owner or a collaborator answers', `${refusals.length} notice(s)`);
  mark = (await calls()).length;
  await (typed ? answerSlack('U_CAROL', typed) : click('U_CAROL', `dec:1:${id}`));
} else if (typed) {
  await post('/__tg/update', { message: {
    message_id: 900, text: typed, from: { id: 1, is_bot: false, username: 'alice_tg' }, chat: { id: 5, type: 'private' },
    reply_to_message: { message_id: Number(await promptMessageId()) }
  } });
} else {
  await post('/__tg/update', { callback_query: {
    id: 'cb-proof', data: `dec:1:${id}`, from: { id: 1, username: 'alice_tg' },
    message: { message_id: Number(await promptMessageId()), chat: { id: 5, type: 'private' } }
  } });
}

let closed;
for (let i = 0; i < 60 && closed?.status !== 'answered'; i++) { await sleep(250); closed = await api('alice', `/api/decisions/${id}`); }
const who = via === 'slack' ? 'carol' : 'alice';
check(closed.status === 'answered' && closed.answer === expected && closed.answerOption === (typed ? null : 1) && closed.answeredBy === who && closed.answeredVia === via,
  `the ${via} answer is recorded as ${who}'s, via ${via}`, `${closed.answer} by ${closed.answeredBy} via ${closed.answeredVia}`);

let all = [];
for (let i = 0; i < 40; i++) {
  all = (await calls()).slice(mark);
  if (all.some(c => c.platform === 'telegram' && c.method === 'editMessageText') && all.some(c => c.platform === 'slack' && c.method === 'chat.update')) break;
  await sleep(250);
}
const label = via === 'slack' ? 'Slack' : 'Telegram';
const tgEdit = all.find(c => c.platform === 'telegram' && c.method === 'editMessageText');
const slackUpdate = all.find(c => c.platform === 'slack' && c.method === 'chat.update');
check(tgEdit && tgEdit.json.text.includes(`${line} — by ${who} via ${label}`) && !tgEdit.json.reply_markup,
  'the Telegram copy now says who decided and has no buttons', tgEdit?.json.text.split('\n').at(-1));
check(slackUpdate && slackUpdate.json.text.includes(`${line} — by ${who} via ${label}`) && slackUpdate.json.blocks?.length === 0,
  'the Slack copy now says who decided and has no buttons', slackUpdate?.json.text.split('\n').at(-1));

if (typed && ownThread) {
  await say('U_CAROL', 'make it Tuesday');
  const late = (await calls()).slice(mark).filter(c => c.method === 'chat.postEphemeral').at(-1);
  check(late && /already answered/.test(late.json.text) && (await api('alice', `/api/decisions/${id}`)).answer === expected,
    'a late reply in its thread is told the request is closed, and changes nothing');
}

if (via === 'telegram') {
  await click('U_ALICE', `dec:0:${id}`);
  const late = (await calls()).slice(mark).filter(c => c.method === 'chat.postEphemeral').at(-1);
  check(late && /already answered/.test(late.json.text), 'a late Slack click is told the request is closed');
  check((await api('alice', `/api/decisions/${id}`)).answer === expected, 'and changes nothing');
}

if (process.env.HOST_LOG) {
  check(typedInto() === terminal, 'no relay answer was typed into a terminal');
}

const result = { via, pass: checks.every(c => c.ok), passed: checks.filter(c => c.ok).length, total: checks.length };
console.log(`RESULT ${JSON.stringify(result)}`);
process.exit(result.pass ? 0 : 1);

// The Telegram message id of the prompt, as the relay stored it on the request.
// The relay stores it right after the Bot API answered sendMessage, so it can lag the send by a moment.
async function promptMessageId(platform = 'telegram') {
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${host}/__relay/prompt/${id}?platform=${platform}`);
    if (res.ok) return (await res.json()).messageRef;
    await sleep(100);
  }
  throw new Error('the prompt was never stored');
}
