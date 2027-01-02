// Some pages show a form value after decoding it, changing case or collapsing
// whitespace. Match those presentations without rewriting unrelated page text.
const fold = text => text.replace(/\s+/gu, ' ').toLowerCase();
// Soft hyphens, zero-width characters, direction marks. Nobody sees them between the letters of a value.
const INVISIBLE = /[\u00ad\u200b-\u200f\u2060-\u2064\ufeff]/gu;
// With them as well: a value can contain its own.
const folds = text => {
  const visible = text.replace(INVISIBLE, '');
  return visible === text ? [fold(text)] : [fold(text), fold(visible)];
};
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
  const result = new Set([...folds(text), ...folds(plain)]);
  for (const candidate of [text, plain]) {
    if (!/[+%]/.test(candidate)) continue;
    for (const form of [candidate, candidate.replaceAll('+', ' ')]) {
      // A legacy form can use single-byte encoding even on a UTF-8 site.
      for (const encoding of ['utf8', 'latin1']) {
        const unescaped = form.replace(/(?:%[0-9a-f]{2})+/gi, bytes => Buffer.from(bytes.replaceAll('%', ''), 'hex').toString(encoding));
        for (const variant of folds(unescaped)) result.add(variant);
      }
    }
  }
  return result;
}

const unchanged = text => text;

export class PageText {
  #origins = new Map();
  #revision = 0;

  remember(text, name, sites) {
    for (const site of sites) {
      if (!this.#origins.has(site)) this.#origins.set(site, new SiteText());
      this.#origins.get(site).remember(text, name);
    }
    this.#revision++;
  }

  get active() { return this.#origins.size > 0; }
  get revision() { return this.#revision; }

  // For pictures: every value, wherever it is shown. A value on a site it was not typed for is worse, not better.
  get reach() { return Math.max(0, ...[...this.#origins.values()].map(site => site.longest)); }
  contains = text => {
    const variants = decoded(text);
    return [...this.#origins.values()].some(site => site.shownIn(variants));
  };

  forDialog(origin) {
    // The dialog can precede attachment to a new tab. Until the source is
    // known there is no document against which to prepare the dialog text.
    if (!origin && this.#origins.size) return text => text ? '[unavailable]' : text;
    return this.forOrigin(origin);
  }

  filename(origin, text) {
    return this.#origins.get(origin)?.filename(text) ?? text;
  }

  forOrigin(origin) {
    return this.#origins.get(origin)?.mask ?? unchanged;
  }

  // The snapshot reads the main document only. Check its loader on both
  // sides of the read so a navigation cannot mix two documents in one reply.
  read = async (page, collect) => {
    const revision = this.#revision;
    if (!this.#origins.size) {
      const result = await collect(unchanged);
      if (revision !== this.#revision) throw new Error('browser_operation_failed');
      return result;
    }
    const session = await page.context().newCDPSession(page);
    try {
      const frame = async () => (await session.send('Page.getFrameTree')).frameTree.frame;
      const before = await frame();
      if (!before.loaderId || !before.securityOrigin) throw new Error('browser_operation_failed');
      const result = await collect(this.forOrigin(before.securityOrigin));
      const after = await frame();
      if (revision !== this.#revision || before.loaderId !== after.loaderId ||
          before.id !== after.id || before.securityOrigin !== after.securityOrigin)
        throw new Error('browser_operation_failed');
      return result;
    } finally { await session.detach(); }
  };
}

class SiteText {
  #longest = 0;
  #values = new Map();

  remember(text, name) {
    if (!text) return;
    // A code unit can appear as an HTML numeric entity or percent-encoded UTF-8.
    this.#longest = Math.max(this.#longest, text.length * 12);
    this.#values.set(text, { folded: fold(text), label: name ? '[secret:' + name + ']' : '[secret]' });
  }

  get longest() { return this.#longest; }

  shownIn(variants) {
    for (const variant of variants) {
      const joined = variant.replaceAll(' ', '');
      for (const { folded } of this.#values.values()) {
        if (variant.includes(folded)) return true;
        // Shown in several elements, where nothing tells whether there is a space between them.
        const letters = folded.replaceAll(' ', '');
        if (letters.length >= 8 && joined.includes(letters)) return true;
      }
    }
    return false;
  }

  filename(text) {
    // Suggested names may already follow the browser's filename rules.
    const prepared = this.mask(text);
    const normalized = folds(prepared);
    for (const [value, { label }] of this.#values) {
      const cleaned = value.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_');
      if (cleaned !== value && normalized.some(variant => variant.includes(fold(cleaned)))) return label;
    }
    return prepared;
  }

  mask = (text, address = false, limit = 65536) => {
    if (!text || !this.#values.size) return text;
    text = text.slice(0, limit + this.#longest);
    const variants = decoded(text);
    const matches = [...this.#values].filter(([, entry]) => {
      for (const variant of variants) if (variant.includes(entry.folded)) return true;
      return false;
    });
    if (!matches.length) return text.slice(0, limit);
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
    return result.slice(0, limit);
  };
}
