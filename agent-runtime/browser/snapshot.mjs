export class SnapshotRefs {
  #revision = 1;
  #counter = 0;
  #entries = new Map();

  get revision() { return this.#revision; }

  remember(locator) {
    const ref = `e${this.#revision}-${++this.#counter}`;
    this.#entries.set(ref, { revision: this.#revision, locator });
    return ref;
  }

  resolve(ref) {
    const entry = this.#entries.get(ref);
    if (!entry || entry.revision !== this.#revision)
      throw new Error('stale_browser_reference');
    return entry.locator;
  }

  advanceRevision() {
    this.#revision += 1;
    this.#counter = 0;
    this.#entries.clear();
    return this.#revision;
  }
}

const MAX_TEXT = 12_000;
const MAX_NAME = 300;
export async function accessibilitySnapshot(page, refs, mask = text => text) {
  const title = await page.title();
  const url = page.url();
  const candidates = page.locator('a,button,input,label[for],label:has(input[type=file]),textarea,select,[role],[contenteditable="true"]');
  const count = Math.min(await candidates.count(), 100);
  const elements = [];
  for (let index = 0; index < count; index += 1) {
    const locator = candidates.nth(index);
    if (!await locator.isVisible().catch(() => false)) continue;
    const handle = await locator.elementHandle();
    if (!handle) continue;
    const ref = refs.remember(handle);
    const role = await locator.getAttribute('role') || await locator.evaluate(element =>
      element.tagName.toLowerCase());
    const name = (await locator.getAttribute('aria-label')) ||
      (await locator.getAttribute('placeholder')) ||
      (await locator.innerText().catch(() => '')) ||
      (await locator.getAttribute('name')) || '';
    elements.push({ ref, role: mask(role), name: mask(name, false, MAX_NAME).trim().slice(0, MAX_NAME) });
  }
  const text = mask(await page.locator('body').innerText({ timeout: 10_000 }).catch(() => ''), false, MAX_TEXT)
    .replace(/\n{3,}/g, '\n\n').slice(0, MAX_TEXT);
  return { revision: refs.revision, title: mask(title), url: mask(url, true), elements, text };
}