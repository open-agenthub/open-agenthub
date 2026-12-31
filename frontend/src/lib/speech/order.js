const KNOWN = ['browser', 'hub']

/** Where a voice goes, for the places that name it. */
export const DESTINATION = {
  browser: 'your browser’s speech service',
  hub: 'this hub’s transcription service'
}

/** The hub's list, or a list of the one source an older hub names. Never the hub before the browser. */
export function orderedSources(cfg) {
  const listed = Array.isArray(cfg.dictationSources) ? cfg.dictationSources : [cfg.dictationMode]
  const known = listed.filter((source, index) => KNOWN.includes(source) && listed.indexOf(source) === index)
  return known[0] === 'hub' ? ['hub'] : known
}
