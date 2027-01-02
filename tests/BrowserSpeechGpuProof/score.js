// Same scoring as ../BrowserSpeechProof/score.py: normalise, word error rate per clip rounded to
// three digits, plain mean per language. Kept identical so the numbers stay comparable.
function normalise(text) {
  return text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}_\s]/gu, ' ').split(/\s+/).filter(Boolean)
}
function wordErrorRate(reference, hypothesis) {
  const ref = normalise(reference)
  const hyp = normalise(hypothesis)
  let row = hyp.map((_, i) => i + 1)
  row.unshift(0)
  for (let i = 1; i <= ref.length; i++) {
    const next = [i]
    for (let j = 1; j <= hyp.length; j++)
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1))
    row = next
  }
  return Math.round(row[hyp.length] / ref.length * 1000) / 1000
}
const mean = values => values.reduce((a, b) => a + b, 0) / values.length
