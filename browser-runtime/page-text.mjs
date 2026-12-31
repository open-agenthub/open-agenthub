// Some pages show a form value after decoding it, changing case or collapsing
// whitespace. Match those presentations without rewriting unrelated page text.
const fold = text => text.replace(/\s+/gu, ' ').toLowerCase();
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decoded(text) {
  const plain = text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (whole, entity) => {
    const key = entity.toLowerCase();
    if (entities[key]) return entities[key];
    const value = Number(key.slice(1).replace(/^x/, '0x'));
    return value <= 0x10ffff ? String.fromCodePoint(value) : whole;
  }).replace(/\\(?:["\\/bfnrt]|u[0-9a-f]{4})/gi, token => {
    try { return JSON.parse('"' + token + '"'); } catch { return token; }
  });
  const result = new Set([fold(text), fold(plain)]);
  for (const candidate of [text, plain]) {
    if (!/[+%]/.test(candidate)) continue;
    for (const form of [candidate, candidate.replaceAll('+', ' ')]) {
      // A legacy form can use single-byte encoding even on a UTF-8 site.
      for (const encoding of ['utf8', 'latin1']) {
        result.add(fold(form.replace(/(?:%[0-9a-f]{2})+/gi, bytes =>
          Buffer.from(bytes.replaceAll('%', ''), 'hex').toString(encoding))));
      }
    }
  }
  return result;
}

export class PageText {
  #values = new Map();

  remember(text, name) {
    if (!text) return;
    this.#values.set(text, { folded: fold(text), label: name ? '[secret:' + name + ']' : '[secret]' });
  }

  mask = (text, address = false) => {
    if (!text || !this.#values.size) return text;
    const variants = decoded(text);
    const matches = [...this.#values].filter(([, entry]) => {
      for (const variant of variants) if (variant.includes(entry.folded)) return true;
      return false;
    });
    if (!matches.length) return text;
    if (address) {
      // Query strings and paths can contain a mix of literal and encoded bytes.
      try {
        const origin = new URL(text).origin;
        if (origin !== 'null' && !matches.some(([, entry]) => fold(origin).includes(entry.folded)))
          return origin + '/[secret]';
      } catch { /* An incomplete address is still page text. */ }
      return '[secret]';
    }
    let result = text;
    for (const [value, { label }] of matches.sort(([a], [b]) => b.length - a.length))
      result = result.replaceAll(value, () => label);
    // A transformed spelling may span several original characters. Do not
    // splice a normalized offset into the original string.
    const remaining = decoded(result);
    for (const [, entry] of matches)
      for (const variant of remaining) if (variant.includes(entry.folded)) return entry.label;
    return result;
  };
}
