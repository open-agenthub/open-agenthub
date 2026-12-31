// The quiet "a newer model of this family exists" hint beside the composer (#998,
// docs/design/reported-model.md). A missing hint costs a look at the picker; a wrong one sends a
// running conversation to a model nobody meant. So everything not recognised for certain is no hint.

// Family, version and an optional date, and nothing else: a suffix such as -fast or [1m] is another
// variant, not a newer model. Two naming schemes, because other vendors' names do not say reliably
// which part is the version.
const CLAUDE = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/
const GPT = /^gpt-(\d{1,2})(?:\.(\d{1,2}))?(?:-([a-z]+))?$/
const UNFINISHED = /\b(preview|beta|alpha|experimental|exp|fast|free|latest|test)\b/i

function parse(id) {
  const text = String(id || '')
  if (UNFINISHED.test(text)) return null
  const claude = CLAUDE.exec(text)
  if (claude) return { family: `claude ${claude[1]}`, major: Number(claude[2]), minor: Number(claude[3] || 0) }
  const gpt = GPT.exec(text)
  // Without a word after the version there is no family to stay in.
  return gpt?.[3] ? { family: `gpt ${gpt[3]}`, major: Number(gpt[1]), minor: Number(gpt[2] || 0) } : null
}

// What a switch would send. An alias of the family, or the very model it stands for: "opus[1m]" can
// carry the same resolved id and label as "opus" and still be another variant.
function submits(id, found) {
  const named = parse(id)
  return named ? named.family === found.family && newerThan(named, found) === 0 : found.family === `claude ${id}`
}

const newerThan = (a, b) => a.major - b.major || a.minor - b.minor

// "Opus" alone, the CLI's label for its alias, would not say which one is newer.
function nameOf(model, id) {
  const claude = CLAUDE.exec(id)
  if (!claude) return model.label || id
  return `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
}

/**
 * The newest listed model of the reported model's family, as { id, name } with the id a switch
 * takes, or null. `view` is the session's catalog answer, `reported` the id the agent reported.
 */
export function newerModel(view, reported) {
  const catalog = view?.catalog
  // Only a list the service gave this account. A fallback, an endpoint's own names and a list the
  // CLI merely ships would offer models the account may not have.
  if (catalog?.state !== 'ok' || catalog.source !== 'cli' || catalog.verified !== true) return null
  const running = parse(reported)
  if (!running) return null
  const models = catalog.models || []
  // The agent reports a 1M-context variant under its plain id, so what it was started on decides.
  const launched = view.selected ? models.find(model => model.id === view.selected) || { id: view.selected }
    : models.find(model => model.isDefault)
  if ([launched?.id, launched?.resolvedId].some(id => id?.includes('['))) return null
  let best = null
  for (const model of models) {
    // "default" stands for whatever the CLI prefers, now and later; picking it is another choice.
    if (model.isDefault && model.resolvedId) continue
    if (UNFINISHED.test(model.label || '')) continue
    const id = model.resolvedId || model.id
    const found = parse(id)
    if (!found || !submits(model.id, found)) continue
    if (found.family !== running.family || newerThan(found, best?.found || running) <= 0) continue
    best = { found, id: model.id, name: nameOf(model, id) }
  }
  // Already chosen, yet something else answers: the picker says so, and choosing it again would not help.
  if (!best || best.id === view.selected) return null
  return { id: best.id, name: best.name }
}
