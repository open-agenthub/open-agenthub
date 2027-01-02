import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { SessionsBackendClient } from './client.mjs';
import { registerContainerTools } from './containers.mjs';
import { withCredentialSelection } from './credentials.mjs';
import { withExpiry } from './expiry.mjs';
import { resolveAgentTarget } from './resolve.mjs';
import { sanitizeSession } from './sanitize.mjs';
import { waitForSession } from './wait.mjs';
import { listSecrets, requestSecret } from './secret-request.mjs';
import { cancelDecision, requestDecision, waitDecision } from './decision.mjs';

const text = value => ({
  content: [{ type: 'text', text: JSON.stringify(value) }]
});

const client = new SessionsBackendClient();
// Instructions, because a CLI that defers tool schemas shows the model little more than this
// server's name, and an agent that did not know secret_request existed asked the user to paste
// an API key into the conversation, where it stays in the transcript (#585).
const server = new McpServer({ name: 'agenthub_sessions', version: '1.0.0' }, {
  instructions: 'AgentHub platform tools for this session. Secrets: when you need a credential '
    + '(API key, token, password, key file), call secret_request; never ask the user to paste it '
    + 'into the conversation. secrets_list shows which secrets you already have and where to read '
    + 'them. Decisions: when you need a person to choose — approve a plan, pick between options, '
    + 'confirm something risky or irreversible — call decision_request instead of asking in your '
    + 'output, where nobody may be watching; it reaches the owner in the web app and their chat apps '
    + 'and returns the answer. Agents: agents_list, agent_send and agent_inbox reach other agents; session_create '
    + 'starts a child session for work that can run in parallel. container_run, when offered, starts '
    + 'a service container such as a database next to this session.'
});

const register = (name, config, handler) => server.registerTool(name, config, async input => {
  try { return await handler(input ?? {}); }
  catch (error) {
    const code = safeError(error, name);
    const message = code === 'chat_inbox_unsupported'
      ? 'This session runs in chat mode and cannot receive inbox messages. Type into its conversation as the owner or a Collaborator instead.'
      : undefined;
    return { content: [{ type: 'text', text: JSON.stringify({ error: code, message }) }], isError: true };
  }
});

const createSchema = z.object({
  title: z.string().max(256).optional(),
  prompt: z.string().max(100_000).optional(),
  mode: z.enum(['Interactive', 'Autonomous', 'Scheduled']).optional().default('Interactive'),
  agent: z.enum(['Claude', 'Codex', 'Cursor']).optional(),
  authMode: z.enum(['Auto', 'Subscription', 'ApiKey']).optional(),
  repos: z.array(z.object({
    url: z.string().max(2048),
    branch: z.string().max(256).optional(),
    // Names the connected Git provider whose token authenticates clone and push. Left out of
    // the schema, zod strips it and the child can clone a public repository but never push.
    providerId: z.string().max(128).optional()
  })).max(32).optional(),
  // Left out of the schema it would be dropped before the hub sees it, and a "false" would start them after all.
  repositorySettings: z.boolean().optional(),
  projectId: z.string().max(128).optional(),
  parentSessionId: z.string().max(128).optional(),
  schedule: z.string().max(128).optional(),
  timeZone: z.string().max(128).optional().describe("IANA zone for Scheduled sessions, default Etc/UTC"),
  mcpConfigJson: z.string().max(512_000).optional(),
  mcpServerIds: z.array(z.string().max(128)).max(64).optional(),
  policy: z.record(z.string(), z.unknown()).optional(),
  image: z.string().max(512).optional(),
  runAsRoot: z.boolean().optional(),
  autoApprove: z.boolean().optional(),
  cpu: z.string().max(32).optional(),
  memory: z.string().max(32).optional()
    .describe('Memory request in Mi or Gi, e.g. "1Gi"; at least 256Mi by default. "m" means milli, so "512m" is half a byte.'),
  cpuLimit: z.string().max(32).optional()
    .describe('CPU limit, e.g. "4"; omitted = the instance default. At most the instance ceiling and at least cpu.'),
  memoryLimit: z.string().max(32).optional()
    .describe('Memory limit in Mi or Gi, e.g. "8Gi"; omitted = the instance default. At most the instance ceiling and at least memory.'),
  // Text with a unit, converted to seconds before the HTTP call — see expiry.mjs for why.
  autoDeleteAfter: z.string().max(16).optional(),
  autoDeleteFrom: z.enum(['start', 'lastActivity']).optional(),
  // Which stored provider login the child mounts (omitted = the owner's default account) and
  // which stored git tokens it gets, as comma-separated ids — text, not an array, so an
  // already-connected client's call does not fail schema validation (see credentials.mjs).
  // Omitted or "*" = the default token of each host, "none" = no token; at most one per host.
  modelName: z.string().min(1).max(200).optional(),
  modelEffort: z.string().min(1).describe('Thinking level offered for this named model. Higher levels take longer and use more of your allowance.').optional(),
  credentialId: z.string().max(64).optional(),
  gitPatIds: z.string().max(4096).optional(),
  // Which of this session's secrets (secrets_list → id) the child gets, comma-separated; omitted =
  // eligible selection and inheritable grants, "none" = none (docs/session-secrets.md).
  secretIds: z.string().max(4096).optional(),
  // Whether the hub moves the child to another account when its own hits a usage limit
  // (docs/account-limits.md); omitted = auto.
  accountFailover: z.enum(['auto', 'off']).optional()
});

register('session_create', {
  description: 'Create and start a child session under this agent session. It joins this session\'s '
    + 'project and, unless mcpConfigJson or mcpServerIds are given, gets the same MCP servers (mcpServerIds can '
    + 'name only library servers this session has) — so it '
    + 'shows up in agents_list and can be reached with agent_send, and has agent_inbox/agent_send '
    + 'itself to report back. Default mode is Interactive. New sessions run tools without asking '
    + 'unless auto-approve is turned off. Pass autoApprove: false to require approval. '
    + 'A repo on a host this session '
    + 'already uses a connected Git provider for gets that provider, so the child can push; name '
    + 'providerId on a repo to choose one yourself. hasMcp in the result counts '
    + 'only user MCP servers; the built-in agenthub tools are there in every mode except Scheduled. '
    + 'A Scheduled session has no browser either; only its owner can allow it one, in the web app. '
    + 'autoDeleteAfter ("90m", "12h", "3d") makes the child delete itself after that long since '
    + 'its last use or work (autoDeleteFrom "lastActivity", the default) or since its start, even while it works. '
    + 'credentialId picks the stored provider login and gitPatIds (comma-separated, one per host, "none" for no '
    + 'token) the git tokens the child gets. secretIds (comma-separated ids from secrets_list, "none" for none) '
    + 'narrows the secrets selected for it; omitted, it inherits the project selection this session holds and grants marked inheritToChildren. Its own secrets_list shows which of them arrive. Non-inheritable grants cannot be requested. accountFailover "off" keeps the child on its account '
    + 'when that hits a usage limit; the default "auto" moves it to another available one. '
    + 'A repository this session does not have starts without its own agent settings (MCP servers, hooks, plugins, skills) '
    + 'unless the owner allowed them for it; repositorySettingsReason in the result then says so, and only the owner can change it. '
    + 'repositorySettings: false leaves them out in any case. '
    + 'Values of this session\'s secrets in title and prompt are replaced by their names, such as [secret:DEPLOY_TOKEN], and the '
    + 'result\'s note says so; the child gets a secret through secretIds.',
  inputSchema: createSchema
}, async (body) => text(sanitizeSession(await client.create(withCredentialSelection(withExpiry(body))))));

register('secrets_list', {
  description: 'The secrets this session has, by id, name and delivery, and where to find each: an '
    + 'environment variable ($NAME) or a file in ~/.secrets. Never the values — read those from the '
    + 'environment or the file yourself, and do not print them.',
  inputSchema: z.object({})
}, async () => text(await listSecrets(client)));

register('secret_request', {
  description: 'Ask the session owner for a secret you need (an API key, a token, a key file) instead '
    + 'of asking for it in the conversation. Give the name it should have (an environment variable '
    + 'name, or a file name for ~/.secrets), delivery "env" or "file", and what it is for. To sign in to a '
    + 'website, use delivery "browser" and site (its https address): the person confirms the site, and '
    + 'browser_type then types it by its name, without you ever having it. The owner '
    + 'gets a notification, enters the value in the web app and grants it to this session; you never '
    + 'see it here. Waits up to waitMinutes (default 10, at most 30) and returns status "provided" '
    + 'with where to find it, or "not provided" when the owner refused or did not answer. A secret '
    + 'this session already has is answered at once. A variable is only set from the next start of '
    + 'the session; a file appears in the running session.',
  inputSchema: z.object({
    name: z.string().min(1).max(64),
    delivery: z.enum(['env', 'file', 'browser']).optional().default('env'),
    site: z.string().max(2048).optional(),
    purpose: z.string().max(500).optional(),
    waitMinutes: z.number().min(0).max(30).optional()
  })
}, async (input) => text(await requestSecret(client, input)));

register('decision_request', {
  description: 'Ask the person supervising this session to decide something, and wait for the answer. '
    + 'Use it whenever you need a human choice — approve a plan, pick an option, confirm a risky or '
    + 'irreversible step — rather than asking in your output, which nobody may be watching. The question '
    + 'appears in the owner\'s "Needs you" inbox in the web app and in their chat apps; the owner or a '
    + 'collaborator of this session answers. Give a one-line question, up to 10 short options (or none '
    + 'for an open question), and context: what you found, the trade-offs, what you recommend. '
    + 'By default the person can answer in their own words instead of picking an option, so be ready for an '
    + 'answer you did not list; set allowText false only when nothing but the listed options makes sense, '
    + 'such as a strict yes/no gate. urgency low|normal|high; deadlineMinutes closes the '
    + 'request as "expired" if nobody answered by then. Waits up to waitMinutes (default 10, at most 30). '
    + 'Returns status "answered" with answer and answeredBy, plus option (the index) when an option was '
    + 'picked, or freeText true and a note when the person wrote their own answer: follow what it says '
    + 'rather than mapping it to the nearest option; "pending" when nobody answered in time — the '
    + 'request stays open, so call decision_wait later; "expired" or "cancelled" otherwise. Asking the same question again returns '
    + 'the open request.',
  inputSchema: z.object({
    question: z.string().min(1).max(500),
    options: z.array(z.string().min(1).max(100)).max(10).optional(),
    allowText: z.boolean().optional()
      .describe('Accept an answer in the person\'s own words besides the options. Default true.'),
    context: z.string().max(4000).optional(),
    urgency: z.enum(['low', 'normal', 'high']).optional(),
    deadlineMinutes: z.number().int().min(1).max(10_080).optional(),
    waitMinutes: z.number().min(0).max(30).optional()
  })
}, async (input) => text(await requestDecision(client, input)));

register('decision_wait', {
  description: 'Keep waiting for the answer to a decision_request that returned "pending". Waits up to '
    + 'waitMinutes (default 10, at most 30; 0 just checks) and returns the same shape as decision_request.',
  inputSchema: z.object({
    id: z.string().min(1).max(64),
    waitMinutes: z.number().min(0).max(30).optional()
  })
}, async (input) => text(await waitDecision(client, input)));

register('decision_cancel', {
  description: 'Withdraw a decision request you no longer need answered, so it leaves the owner\'s inbox. '
    + 'Returns the final state, which is "answered" if somebody answered first.',
  inputSchema: z.object({ id: z.string().min(1).max(64) })
}, async (input) => text(await cancelDecision(client, input)));

register('account_status', {
  description: 'Which provider account this session (no sessionId) or a descendant runs on, whether that '
    + 'account is at its usage limit (isExhausted, exhaustedUntil), the accountFailover setting, and '
    + 'the owner\'s other stored accounts of the same provider as alternatives. If your own output says '
    + 'you hit a usage limit, call this and account_switch to an alternative.',
  inputSchema: z.object({ sessionId: z.string().min(1).max(128).optional() })
  // Not a session record; sanitizeSession's allowlist would strip all of it.
}, async ({ sessionId }) => text(await client.accountStatus(sessionId)));

register('account_switch', {
  description: 'Move this session (no sessionId) or a running descendant to another stored provider '
    + 'account (an id from account_status). The agent restarts with the other login and resumes its '
    + 'conversation — switching yourself is allowed and ends your current turn. Fails with '
    + 'sessions_backend_http_409 without a live pod, sessions_backend_http_400 for an unknown account '
    + 'or an API-key session, sessions_backend_http_502 when the pod did not take the file.',
  inputSchema: z.object({
    sessionId: z.string().min(1).max(128).optional(),
    credentialId: z.string().min(1).max(64)
  })
}, async ({ sessionId, credentialId }) => text(sanitizeSession(await client.switchAccount(sessionId, credentialId))));

register('context_clear', {
  description: 'Schedule clearing this session after the current turn ends and no CLI menu is open, '
    + 'then deliver followUp as the first message of the fresh conversation. Put a short self-handover '
    + '(current state and open tasks) in followUp so you can continue: it is saved before the clear and '
    + 'is the first message of the fresh conversation, retried until the CLI has taken it. The result '
    + 'acknowledges scheduling: finish this turn naturally. Previous turns remain readable in Workspace; '
    + 'memory and skills stay. '
    + 'This tool cannot target a child or another session.',
  inputSchema: z.object({ followUp: z.string().min(1).max(16_000) }).strict()
}, async ({ followUp }) => text(await client.clearContext(followUp)));

register('session_get', {
  description: 'Get a descendant or a session shared with this session owner by id.',
  inputSchema: z.object({ id: z.string().min(1).max(128) })
}, async ({ id }) => text(sanitizeSession(await client.get(id))));

register('session_list', {
  description: 'List direct child sessions of this agent session.',
  inputSchema: z.object({})
}, async () => text(sanitizeSession(await client.listChildren())));

register('session_wait', {
  description: 'Poll a descendant or a session shared with this session owner until Succeeded or Failed, or timeout.',
  inputSchema: z.object({
    id: z.string().min(1).max(128),
    timeoutMs: z.number().int().min(1).max(86_400_000).optional(),
    intervalMs: z.number().int().min(1).max(60_000).optional()
  })
}, async ({ id, timeoutMs, intervalMs }) =>
  text(await waitForSession(childId => client.get(childId), id, { timeoutMs, intervalMs })));

register('session_pause', {
  description: 'Save and pause a running session. Pausing stops background processes. Check session_get for mode. Autonomous sessions require interrupt=true and only their owner can resume them. Wait for idle unless the owner explicitly wants to interrupt. Reuse the request UUID only to check a lost reply. Use a new UUID for a new attempt.',
  inputSchema: z.object({ id: z.string().min(1).max(128), requestId: z.string().uuid(),
    reason: z.string().min(1).max(500), interrupt: z.boolean().optional() })
}, async ({ id, ...request }) => text(await client.control(id, 'pause', request)));

register('session_resume', {
  description: 'Resume a paused or failed session. Autonomous tasks must never have started. Reuse the request UUID only to check a lost reply. Use a new UUID for a new attempt. If the owner paused, wait for the returned decision and repeat with its decisionId.',
  inputSchema: z.object({ id: z.string().min(1).max(128), requestId: z.string().uuid(),
    reason: z.string().min(1).max(500), decisionId: z.string().max(64).optional() })
}, async ({ id, ...request }) => text(await client.control(id, 'resume', request)));

register('session_delete', {
  description: 'Delete a descendant session (pod and record). Does not cascade to its children.',
  inputSchema: z.object({ id: z.string().min(1).max(128) })
}, async ({ id }) => text(sanitizeSession(await client.delete(id))));

register('session_convert', {
  description: 'Continue a finished or paused Autonomous descendant session as an Interactive one, so '
    + 'a person can take its conversation on (hand them its id). Claude, Codex, OpenCode and OpenClaw keep the conversation. '
    + 'Cursor starts a new one in the same workspace. Resumes right away unless resume is '
    + 'false. Fails with sessions_backend_http_409 while the session is running or is not Autonomous.',
  inputSchema: z.object({
    sessionId: z.string().min(1).max(128),
    uiMode: z.enum(['terminal', 'chat']).optional(),
    // Off by default: a person is now there to answer tool requests.
    autoApprove: z.boolean().optional(),
    resume: z.boolean().optional()
  })
}, async ({ sessionId, ...body }) => text(sanitizeSession(await client.convert(sessionId, body))));

register('agents_list', {
  description: 'List the agents (sessions) of this session\'s project: id, title (= agent name), '
    + 'description (what the agent is for), phase. Also lists this session\'s parent chain and the '
    + 'children it created, whatever their project, and named sessions shared with its owner.',
  inputSchema: z.object({})
}, async () => text(await client.listProjectAgents()));

register('agent_send', {
  description: 'Send a message/task to a peer agent (anyone in agents_list). "to" is a session id or a '
    + 'unique agent title (see agents_list); an ambiguous title fails with the candidate list. '
    + 'Shared sessions require collaborator access and accept normal priority only. '
    + 'Plain messages wait for agent_inbox or the next turn on supported runtimes. priority requests delivery during the '
    + 'current turn. interrupt also requests a stop first (implies priority). '
    + 'Autonomous and scheduled sessions take priority and interrupt only on Claude; elsewhere nothing is stopped, and when the running session refuses it, the result is inbox with the reason non_interactive. '
    + 'The result\'s deliveredVia says where it went: inbox, injected, mod (queued for the running agent, which may not have read it yet) or next_turn (waiting for the next turn, still available to agent_inbox). '
    + 'deliveryNote explains queue timing when available. An answer is the only proof that it was read. '
    + 'Values of this session\'s secrets are replaced by their names, such as [secret:DEPLOY_TOKEN], and the result\'s note says so; '
    + 'a peer that needs the value asks for it with secret_request.',
  inputSchema: z.object({
    to: z.string().min(1).max(256),
    message: z.string().min(1).max(4000),
    priority: z.boolean().optional(),
    interrupt: z.boolean().optional()
  })
}, async ({ to, message, priority, interrupt }) => {
  const agents = await client.listProjectAgents();
  let targetId;
  try {
    targetId = resolveAgentTarget((Array.isArray(agents) ? agents : []).filter(a => !a?.self), to);
  } catch (error) {
    if (error?.code !== 'agent_not_found' && error?.code !== 'agent_title_ambiguous') throw error;
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: error.code, candidates: error.candidates ?? [] }) }],
      isError: true
    };
  }
  return text(await client.sendAgentMessage(targetId, message, { priority, interrupt }));
});

register('agent_inbox', {
  description: 'Fetch new messages/tasks sent to this agent and mark them delivered (max 4 per call — '
    + 'call again for more). Pass waitSeconds (up to 60) to long-poll; loop to keep waiting for new tasks. '
    + 'Reply with agent_send.',
  inputSchema: z.object({ waitSeconds: z.number().int().min(0).max(60).optional() })
}, async ({ waitSeconds }) => text(await client.inbox(waitSeconds ?? 0)));

if (process.env.AGENTHUB_CONTAINERS_ENABLED === '1') registerContainerTools(register, client);

function safeError(error, tool) {
  if (error?.detail === 'chat_inbox_unsupported') return error.detail;
  if (error?.message === 'sessions_backend_http_503' && error.detail === 'temporarily_unavailable_try_again')
    return 'Open AgentHub could not take this request right now, so ' + ({ agent_send: 'the message was not sent. ', agents_list: 'there is no list. ', session_create: 'no session was created. ' }[tool] ?? 'nobody was asked. ')
      + 'Wait about half a minute, then call this tool again with the same input.';
  const message = error instanceof Error ? error.message : '';
  const stable = [
    'sessions_backend_not_configured', 'sessions_backend_invalid_url',
    'sessions_backend_response_too_large', 'sessions_backend_invalid_json', 'autodelete_invalid_duration'
  ];
  return stable.find(code => message.includes(code)) ??
    (/sessions_backend_http_\d{3}/.exec(message)?.[0]) ?? 'sessions_operation_failed';
}

await server.connect(new StdioServerTransport());
