// What of an answer is spoken, and in which language (docs/conversation-mode.md).

// Words that hardly occur outside their language. English terms in a German sentence ("der Build",
// "Pull Request") are nouns and score nothing, so the sentence keeps its German voice. Words two of
// these languages share ("die", "in", "was", "son") are left out for the same reason.
const WORDS = {
  en: 'the and is are of to with that this from have has been it you your not will can which were would should there',
  de: 'der das und ist nicht ein eine einen mit für auf den dem des sich auch wird werden wurde wurden habe haben ich noch nur bei nach oder aber wenn sind kein keine jetzt',
  fr: 'le les et est une dans pour pas avec sur sont vous nous cette qui aux été mais ou je il elle',
  es: 'el los las es una para por con del está son pero como más esta este hay ya',
  it: 'il di che è una per non con sono della nel gli anche questo questa più',
  pt: 'o os é um uma para não com do da em são mais foi está você',
  nl: 'het een van is niet met voor op zijn ook maar er deze worden heeft naar'
}
const SETS = Object.entries(WORDS).map(([language, words]) => [language, new Set(words.split(' '))])
const SCRIPTS = [['ja', /[\u3040-\u30ff]/g], ['ko', /[\uac00-\ud7af]/g], ['zh', /[\u4e00-\u9fff]/g], ['ru', /[\u0400-\u04ff]/g],
  ['ar', /[\u0600-\u06ff]/g], ['el', /[\u0370-\u03ff]/g], ['he', /[\u0590-\u05ff]/g], ['hi', /[\u0900-\u097f]/g]]

export const primary = language => String(language || '').split(/[-_]/)[0].toLowerCase()

/**
 * The language of a whole answer. One for all of it: chosen sentence by sentence, the voice would
 * change in the middle. Too little to tell ("OK.") keeps the language the person speaks.
 */
export function languageOf(text, spoken = 'en') {
  const letters = (text.match(/\p{L}/gu) || []).length
  for (const [language, script] of SCRIPTS) if ((text.match(script) || []).length > letters * 0.3) return language
  const words = text.toLowerCase().match(/\p{L}+/gu) || []
  const scores = SETS.map(([language, set]) => [language, words.filter(word => set.has(word)).length]).sort((a, b) => b[1] - a[1])
  const [[best, most], [, second]] = scores
  return most >= 2 && most >= second * 1.3 ? best : primary(spoken)
}

// The few things the page itself says. Another language gets none of them: an English phrase read by,
// say, a Polish voice is noise.
const PHRASES = {
  en: { snippet: '(code)', code: 'Code omitted.', table: 'Table omitted.', diagram: 'Diagram omitted.', more: 'The answer goes on. The rest is on the screen.',
    approval: 'The agent needs your approval. Please decide on the screen.', question: 'The agent has a question. Please answer on the screen.',
    secret: 'The agent asks for a secret. Please enter it on the screen.' },
  de: { snippet: '(Code)', code: 'Code ausgelassen.', table: 'Tabelle ausgelassen.', diagram: 'Diagramm ausgelassen.', more: 'Die Antwort geht weiter. Der Rest steht auf dem Bildschirm.',
    approval: 'Der Agent braucht deine Freigabe. Bitte entscheide am Bildschirm.', question: 'Der Agent hat eine Frage. Bitte antworte am Bildschirm.',
    secret: 'Der Agent bittet um ein Geheimnis. Bitte gib es am Bildschirm ein.' },
  fr: { snippet: '(code)', code: 'Code omis.', table: 'Tableau omis.', diagram: 'Diagramme omis.', more: 'La réponse continue. La suite est à l’écran.',
    approval: 'L’agent a besoin de votre accord. Décidez à l’écran.', question: 'L’agent a une question. Répondez à l’écran.',
    secret: 'L’agent demande un secret. Saisissez-le à l’écran.' },
  es: { snippet: '(código)', code: 'Código omitido.', table: 'Tabla omitida.', diagram: 'Diagrama omitido.', more: 'La respuesta continúa. El resto está en la pantalla.',
    approval: 'El agente necesita tu aprobación. Decide en la pantalla.', question: 'El agente tiene una pregunta. Responde en la pantalla.',
    secret: 'El agente pide un secreto. Introdúcelo en la pantalla.' }
}
export const phrase = (key, language) => PHRASES[primary(language)]?.[key] || ''

const isTableRow = line => /^\s*\|.*\|\s*$/.test(line)

/** An answer's markdown as paragraphs to speak: no code, tables, addresses or markup. */
export function spokenParagraphs(markdown, language) {
  const out = []
  let current = [], fence = null, table = false, blank = true, inList = false, indented = false
  const flush = () => { if (current.length) out.push(current.join(' ')); current = [] }
  // One notice for several blocks in a row.
  const omit = key => { flush(); const said = phrase(key, language); if (said && out.at(-1) !== said) out.push(said) }
  for (const line of String(markdown || '').replace(/\r\n?/g, '\n').split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})\s*(\S*)/.exec(line)
    if (fence) { if (mark && mark[1].startsWith(fence) && !mark[2]) fence = null; continue }
    if (mark) { fence = mark[1]; omit(mark[2].toLowerCase() === 'mermaid' ? 'diagram' : 'code'); continue }
    // Four spaces are code after an empty line, but inside a list they are the item's next paragraph.
    if (line.trim() && /^(?: {4}|\t)/.test(line) && !inList && (blank || indented)) { if (!indented) omit('code'); indented = true; continue }
    if (line.trim()) indented = false
    if (isTableRow(line)) { if (!table) omit('table'); table = true; continue }
    table = false
    const item = /^\s*(?:[-*+]|\d+[.)])\s+/.test(line), heading = /^\s*#{1,6}\s/.test(line)
    blank = !line.trim()
    if (item) inList = true
    else if (!blank && !/^\s/.test(line)) inList = false
    if (blank || item || heading || /^\s*(?:[-*_]\s*){3,}$/.test(line)) flush()
    const text = inline(line.replace(/^\s*(?:>\s*)+/, '').replace(/^\s*(?:#{1,6}|[-*+])\s+/, '').replace(/^\[[ xX]\]\s+/, '').replace(/^\s*(?:[-*_]\s*){3,}$/, ''), language)
    if (text) current.push(text)
    if (heading) flush()
  }
  flush()
  // A pause after headings and list items, which carry no full stop.
  return out.filter(text => /[\p{L}\p{N}]/u.test(text)).map(text => /[.!?:;…。！？]["'”»)]?$/u.test(text) ? text : text + '.')
}

// Keys, tokens, hashes: twenty characters and more without a gap, letters and digits mixed. Nobody can
// follow them by ear, and somebody else in the room could write them down. A path is not one.
const KEY_LIKE = /(?<![\w/.-])(?=[\w+/=.-]*\d)(?=[\w+/=.-]*[A-Za-z])(?![\w./-]*\/[\w-]+\.\w{1,5}(?![\w/+=]))[\w+/=.-]{20,}/g
const LONG_CODE = 40

function inline(text, language) {
  const left = phrase('snippet', language)
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // An address is read as its host; letter by letter it takes half a minute.
    .replace(/<?\bhttps?:\/\/(?:www\.)?([^\s/<>)]+)[^\s<>)]*>?/g, '$1')
    .replace(/`+([^`]+)`+/g, (_, code) => code.length > LONG_CODE ? ` ${left} ` : code)
    .replace(KEY_LIKE, ` ${left} `)
    // Tags go; a bracket left over ("a < b") is nothing a voice can say.
    .replace(/<[^<>]*>/g, ' ').replace(/[<>]/g, ' ')
    .replace(/(\*\*|__|~~)(?=\S)(.*?\S)\1/g, '$2')
    .replace(/(^|[\s(])[*_](?=\S)(.*?\S)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    // Keycaps and digits are Emoji too; only pictures go.
    .replace(/\p{Extended_Pictographic}[\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}\p{Extended_Pictographic}]*/gu, '')
    .replace(/\s+/g, ' ').trim()
}

const MAX_CHUNK = 220
/** Sentences, none too long: a speech engine can stop by itself in a long one, and Skip acts between them. */
export function sentences(text, language) {
  let parts
  try { parts = Array.from(new Intl.Segmenter(primary(language) || 'en', { granularity: 'sentence' }).segment(text), part => part.segment.trim()) }
  catch { parts = text.match(/[^.!?。！？]+[.!?。！？]*/g)?.map(part => part.trim()) || [text] }
  return parts.filter(Boolean).flatMap(part => {
    const out = []
    while (part.length > MAX_CHUNK) {
      const cut = Math.max(part.lastIndexOf(', ', MAX_CHUNK) + 1, 0) || part.lastIndexOf(' ', MAX_CHUNK)
      const at = cut > 40 ? cut : MAX_CHUNK
      out.push(part.slice(0, at).trim()); part = part.slice(at).trim()
    }
    return part ? [...out, part] : out
  })
}

// About 45 seconds of speech. Longer, only the beginning is read and the rest is offered.
export const FIRST_PART = 650
/** The answer as { language, first, rest }: sentences to read now and sentences to offer. */
export function speechOf(markdown, spoken) {
  const plain = spokenParagraphs(markdown, '').join('\n')
  const language = languageOf(plain, spoken)
  const all = spokenParagraphs(markdown, language).map(text => sentences(text, language))
  const total = all.flat().join(' ').length
  // A little over is read to the end: "the answer goes on" for one more sentence is no help.
  if (total <= FIRST_PART * 1.4) return { language, first: all.flat(), rest: [] }
  const flat = all.flat()
  let length = 0, count = 0
  while (count < flat.length && (count === 0 || length + flat[count].length <= FIRST_PART)) length += flat[count++].length + 1
  return { language, first: flat.slice(0, count), rest: flat.slice(count) }
}
