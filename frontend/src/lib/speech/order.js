const KNOWN = ['browser', 'hub']

/** The hub's list, or a list of the one source an older hub names. Never the hub before the browser. */
export function orderedSources(cfg) {
  const listed = Array.isArray(cfg.dictationSources) ? cfg.dictationSources : [cfg.dictationMode]
  const known = listed.filter((source, index) => KNOWN.includes(source) && listed.indexOf(source) === index)
  return known[0] === 'hub' ? ['hub'] : known
}
