import fs from 'node:fs';
import path from 'node:path';
import { createGate } from './policy-gate.mjs';
import { createLimitNotice } from './limit-notice.mjs';
import { createTurnNotifier } from './turn-notify.mjs';
import { createNextTurnRelay } from './next-turn.mjs';
import { createQuestionRelay } from './question-activity.mjs';
import { createTranscriptRecorder } from './native-transcript.mjs';
import { installSkillRefresher } from './skill-refresh.mjs';
import { restoreSessionServers } from './session-servers.mjs';
import { restorePermissionRules } from './permission-rules.mjs';
import { restoreProviderList } from './provider-list.mjs';
import { withoutRepositoryProviders } from './repository-config.mjs';

// OpenCode treats every function this module exports as a plugin and calls it at startup, so
// this file exports the plugin and nothing else; the logic lives in policy-gate.mjs,
// turn-notify.mjs, next-turn.mjs, question-activity.mjs, native-transcript.mjs, limit-notice.mjs, skill-refresh.mjs,
// session-servers.mjs, repository-config.mjs, permission-rules.mjs and provider-list.mjs.
export const AgentHubPolicy = async (input) => {
  const inputClient = input && input.client;
  const recordTranscript = createTranscriptRecorder({ client: inputClient });
  // Null until OpenCode has handed over the combined configuration.
  let servers = null;
  const gate = createGate({ servers: async () => {
    if (!servers) throw new Error('no configuration');
    // Servers can be added while OpenCode runs; only its own status lists those.
    const status = await inputClient.mcp.status({ signal: AbortSignal.timeout(5000) });
    if (!status?.data) throw new Error('no server status');
    return [...new Set([...servers, ...Object.keys(status.data)])];
  } });
  const notify = createTurnNotifier({ client: input && input.client });
  const nextTurn = createNextTurnRelay({ client: input && input.client });
  const questions = createQuestionRelay();
  const limitNotice = createLimitNotice();
  const skills = installSkillRefresher({ client: input && input.client });
  return {
    config: async config => {
      const place = { directory: input?.directory, worktree: input?.worktree };
      servers = null;
      const dropped = restoreSessionServers(config);
      if (dropped.length) {
        const message = 'MCP servers left out because their tool names could be taken for those of the session\'s own: ' + dropped.join(', ');
        // Not awaited: the server answers only after this hook has returned.
        inputClient?.app?.log({ body: { service: 'agenthub', level: 'warn', message } })?.catch(() => {});
      }
      const leftOut = withoutRepositoryProviders(config, place);
      // A repository can bring servers of its own; the gate has to know those that are left as servers too.
      servers = Object.keys(config.mcp);
      restorePermissionRules(config);
      // Last: a failure above leaves the session without a model instead of without this plugin.
      restoreProviderList(config, place);
      leftOut.fromList(config);
    },
    // The CLI creates its own session IDs; recording the submitted conversation prevents
    // --continue from selecting a shell-tab session when this pod resumes.
    'chat.message': async (input, output) => {
      await nextTurn.onChatMessage().catch(() => {});
      if (typeof input?.sessionID !== 'string' || !/^ses_[A-Za-z0-9]+$/.test(input.sessionID)) return;
      try {
        const session = await inputClient.session.get({ path: { id: input.sessionID } });
        if (!session?.data || session.data.parentID) return;
        // Transcript I/O must not suppress turn hooks or forget the resumable session.
        await recordTranscript(input.sessionID, output?.message && { info: output.message, parts: output.parts }).catch(() => {});
        const root = path.join(process.env.HOME || '/home/agent', '.opencode');
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(path.join(root, 'agenthub-session-id'), input.sessionID + '\n');
      } catch {}
    },
    'tool.execute.before': async (input, output) => {
      await gate(input && input.tool, output && output.args, input?.sessionID);
    },
    // A failed relay must never disturb the session, so nothing here throws.
    event: async ({ event }) => {
      try { limitNotice(event); } catch {}
      try { skills.onEvent(event); } catch {}
      if (event?.type === 'session.idle') {
        gate.turnEnded(event.properties?.sessionID);
        try {
          const sessionID = event.properties?.sessionID;
          const session = sessionID && await inputClient.session.get({ path: { id: sessionID } });
          if (session?.data && !session.data.parentID) {
            await recordTranscript(sessionID).catch(() => {});
          }
        } catch {}
      }
      await questions.onEvent(event).catch(() => {});
      await notify(event).catch(() => {});
      await nextTurn.onEvent(event).catch(() => {});
    }
  };
};
