#!/usr/bin/env node
// Tells the session agent what the approval request `id` is about, so the Workspace can show the
// command beside Allow and Deny (#835). The hub's own record keeps a fixed descriptor only: the
// chat relays post it. usage: report-approval.mjs <id>, the hook payload on stdin.
import approvals from '../../common/agent-approvals.js';
import { report } from '../../common/fleet-turn-hook.mjs';
import { readAccountEmail, redactAccountEmail } from './account-email.mjs';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
try {
  const approval = approvals.approvalOf(JSON.parse(raw));
  if (approval) {
    const email = readAccountEmail(process.env.HOME);
    for (const field of ['description', 'detail']) approval[field] = redactAccountEmail(approval[field], email);
    for (const entry of approval.more || []) for (const field of ['name', 'value']) entry[field] = redactAccountEmail(entry[field], email);
    await report('approval', process.env, fetch, { approval: { ...approval, id: process.argv[2] } });
  }
} catch {
  // Only the details are lost; the request itself is already filed.
}
