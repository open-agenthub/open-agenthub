/**
 * Lets the plugin decide about every tool call, except where the person or the repository wrote a `deny`.
 *
 * In OpenCode the last matching rule wins. A managed `permission: "allow"` comes after everything
 * and so undid their `deny`. Here "allow" goes in front of their rules, unless they have a `"*"` of
 * their own. `ask` becomes `allow`, because the plugin asks the hub anyway: OpenCode would ask a second time, and
 * `opencode run` answers that question by rejecting it.
 *
 * Throws on a rule it does not know; the session then stays without a model and no `deny` is lost.
 */
export function restorePermissionRules(config) {
  const own = withoutAsk(typeof config.permission === 'string' ? { '*': config.permission } : config.permission ?? {});
  config.permission = '*' in own ? own : { '*': 'allow', ...own };
}

function withoutAsk(rules, nested = false) {
  if (typeof rules !== 'object' || rules === null || Array.isArray(rules)) throw new Error('unknown permission rule');
  return Object.fromEntries(Object.entries(rules).map(([name, rule]) => {
    if (rule === 'ask' || rule === 'allow') return [name, 'allow'];
    if (rule === 'deny') return [name, 'deny'];
    if (nested) throw new Error('unknown permission rule');
    return [name, withoutAsk(rule, true)];
  }));
}
