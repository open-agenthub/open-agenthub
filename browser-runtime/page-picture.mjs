// Covers the values typed by name in a picture of the page (docs/design/browser-secrets.md).
//
// The values never go into the page: a page can replace the functions that would compare them there, and a frame of
// another site would learn a value it was never given. Chromium hands over the text it has laid out, this process
// compares, and the page's side only hears which characters of which nodes to cover.
const ATTEMPTS = 3;
const FRAMES = ['frameattached', 'framedetached', 'framenavigated'];
const UNCHECKED = 'browser_picture_unchecked';
// A page that repeats a value without end is refused instead of searched for minutes.
const MATCHES = 200;

const first = (low, high, holds) => {
  while (low < high) {
    const middle = (low + high) >> 1;
    if (holds(middle)) high = middle; else low = middle + 1;
  }
  return low;
};

/** The shortest stretches [from, to) of the text in which `contains` finds a value. Longer text never loses a match,
 * so both ends are found by halving, whatever spelling matched. `reach` is the longest spelling of a value. */
export function stretches(text, contains, reach) {
  const size = Math.max(4096, reach * 2);
  const found = [];
  for (let start = 0; start < text.length; start += size - reach) {
    const end = Math.min(text.length, start + size);
    let at = Math.max(start, (found.at(-1)?.[0] ?? -1) + 1);
    while (at < end && contains(text.slice(at, end))) {
      const to = first(at + 1, end, stop => contains(text.slice(at, stop)));
      const from = first(at, to - 1, begin => !contains(text.slice(begin + 1, to)));
      if (found.push([from, to]) > MATCHES) throw new Error(UNCHECKED);
      at = from + 1;
    }
    if (end === text.length) break;
  }
  return found;
}

// What a document shows, in order: also in closed shadow roots and generated content, and nothing that is hidden.
// Chromium lists what fields show apart from the text it has laid out.
function shownIn({ nodes, layout }, strings) {
  const shown = [];
  const laidOut = new Set(layout.nodeIndex);
  const name = node => strings[nodes.nodeName[node]] ?? '';
  const add = (node, string, more) => { if (string) shown.push({ at: node, text: string, node: nodes.backendNodeId[node], ...more }); };
  layout.text.forEach((string, index) => {
    let node = layout.nodeIndex[index];
    const text = nodes.nodeType[node] === 3;
    // A script cannot hold generated content, so its element is covered.
    while (name(node).startsWith('::')) node = nodes.parentIndex[node];
    add(node, strings[string], text && { value: strings[nodes.nodeValue[node]] });
  });
  for (const { index, value } of [nodes.inputValue, nodes.textValue])
    index.forEach((node, position) => { if (laidOut.has(node)) add(node, strings[value[position]]); });
  nodes.attributes.forEach((attributes, node) => {
    if (!laidOut.has(node)) return;
    for (let at = 0; at < attributes.length; at += 2)
      if (['placeholder', 'alt'].includes(strings[attributes[at]])) add(node, strings[attributes[at + 1]]);
  });
  nodes.nodeName.forEach((_, node) => {
    if (nodes.nodeType[node] !== 3 || laidOut.has(node)) return;
    let parent = nodes.parentIndex[node];
    if (name(parent) !== 'OPTION') return;
    while (parent >= 0 && name(parent) !== 'SELECT') parent = nodes.parentIndex[parent];
    if (laidOut.has(parent)) shown.push({ at: node, text: strings[nodes.nodeValue[node]], node: nodes.backendNodeId[parent] });
  });
  return shown.sort((a, b) => a.at - b.at);
}

// Per document, and a frame of the same process is a document of its own.
function pieces({ documents, strings }, contains, reach) {
  return documents.map(document => {
    let length = 0;
    const shown = shownIn(document, strings).map(item => ({ ...item, start: (length += item.text.length) - item.text.length }));
    const covered = stretches(shown.map(({ text }) => text).join(''), contains, reach).flatMap(([from, to]) => shown
      .filter(({ start, text }) => start < to && start + text.length > from)
      .flatMap(({ start, text, node, value }) => {
        // Chromium's text differs from the document's where spaces collapse or letters are transformed. Offsets count
        // in the latter: look again there, or cover the whole node.
        if (text === value) return [{ node, from: Math.max(0, from - start), to: Math.min(text.length, to - start) }];
        const again = value && from >= start && to <= start + text.length ? stretches(value, contains, reach) : [];
        return again.length ? again.map(([from, to]) => ({ node, from, to })) : [{ node }];
      }));
    return { frameId: strings[document.frameId], covered };
  }).filter(({ covered }) => covered.length);
}

// Runs in an isolated world of the frame. It covers the given characters, or with `check` tells whether all of them are
// still under what was drawn before. Everything is measured, because a page can zoom or transform its root.
function coverInPage(check, spots, ...nodes) {
  // The value of a field, and a short element as a whole. In a large one only the lines: a page that is one grey
  // area helps nobody.
  const LARGE = 120;
  const rects = spots.flatMap(({ from, to }, index) => {
    const node = nodes[index];
    if (!node?.isConnected) return [];
    const element = node.nodeType === 1 ? node : node.parentElement ?? node.getRootNode().host;
    if (element === node || element.getBoundingClientRect().height <= LARGE) return [...element.getClientRects()];
    const range = document.createRange();
    range.setStart(node, from ?? 0);
    range.setEnd(node, to ?? node.length);
    return [...range.getClientRects()];
  }).filter(({ width, height }) => width && height);
  const state = globalThis;
  const inside = (rect, other) => rect.left >= other.left - 1 && rect.top >= other.top - 1 &&
    rect.right <= other.right + 1 && rect.bottom <= other.bottom + 1;
  const drawn = () => state.cover?.isConnected && state.cover.matches(':popover-open')
    ? state.boxes.map(box => box.getBoundingClientRect()) : [];
  const allCovered = () => { const boxes = drawn(); return rects.every(rect => boxes.some(box => inside(rect, box))); };
  if (check) return allCovered();
  state.cover?.remove();
  state.boxes = [];
  if (!rects.length) return true;
  const create = () => {
    const element = document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
    element.style.setProperty('all', 'initial', 'important');
    return element;
  };
  const set = (element, styles) => {
    for (const [name, value] of Object.entries(styles)) element.style.setProperty(name, value, 'important');
  };
  // On the top layer, above the page's own dialogs. A shadow root keeps the page's styles out.
  state.cover = create();
  state.cover.popover = 'manual';
  set(state.cover, { display: 'block', position: 'absolute', left: '0', top: '0', width: '0', height: '0', 'pointer-events': 'none' });
  const root = state.cover.attachShadow({ mode: 'closed' });
  const probe = create();
  set(probe, { display: 'block', position: 'absolute', left: '0', top: '0', width: '100px', height: '100px' });
  root.append(probe);
  document.documentElement.append(state.cover);
  state.cover.showPopover();
  const origin = probe.getBoundingClientRect();
  probe.remove();
  const scale = { x: origin.width / 100, y: origin.height / 100 };
  for (const rect of rects) {
    const box = create();
    set(box, {
      display: 'block', position: 'absolute', background: '#808080',
      left: `${(rect.left - origin.left) / scale.x}px`, top: `${(rect.top - origin.top) / scale.y}px`,
      width: `${rect.width / scale.x}px`, height: `${rect.height / scale.y}px`
    });
    root.append(box);
    state.boxes.push(box);
  }
  return allCovered();
}

function uncoverInPage() {
  globalThis.cover?.remove();
  globalThis.cover = globalThis.boxes = undefined;
}

// One process of the page: its main frame and the frames that live with it.
class Part {
  worlds = new Map();

  constructor(session) { this.session = session; }

  async pieces(contains, reach) {
    return pieces(await this.session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }), contains, reach);
  }

  async call(frameId, functionToRun, args = []) {
    if (!this.worlds.has(frameId)) {
      const { executionContextId } = await this.session.send('Page.createIsolatedWorld', { frameId, worldName: 'agenthub-picture' });
      this.worlds.set(frameId, executionContextId);
    }
    const { result, exceptionDetails } = await this.session.send('Runtime.callFunctionOn', {
      functionDeclaration: functionToRun.toString(), executionContextId: this.worlds.get(frameId), returnByValue: true, arguments: args
    });
    if (exceptionDetails) throw new Error(UNCHECKED);
    return result.value;
  }

  async cover(found, check) {
    for (const { frameId, covered } of found) {
      await this.call(frameId, () => undefined);
      const nodes = [];
      for (const { node } of covered) {
        const { object } = await this.session.send('DOM.resolveNode', { backendNodeId: node, executionContextId: this.worlds.get(frameId) });
        nodes.push({ objectId: object.objectId });
      }
      const spots = covered.map(({ from, to }) => ({ from, to }));
      if (!await this.call(frameId, coverInPage, [{ value: check }, { value: spots }, ...nodes])) return false;
    }
    return true;
  }

  async uncover() {
    // A frame that is gone took its cover with it.
    for (const frameId of this.worlds.keys()) await this.call(frameId, uncoverInPage).catch(() => undefined);
  }
}

async function partsOf(page) {
  const context = page.context();
  const parts = [new Part(await context.newCDPSession(page))];
  try {
    for (const frame of page.frames().slice(1)) {
      try { parts.push(new Part(await context.newCDPSession(frame))); }
      catch (error) {
        // The snapshot of the frame around it has it. Any other reason would leave a frame unseen.
        if (!/does not have a separate CDP session/.test(error.message)) throw error;
      }
    }
  } catch (error) {
    await close(parts);
    throw error;
  }
  return parts;
}

const close = parts => Promise.all(parts.map(({ session }) => session.detach().catch(() => undefined)));

/** Takes the picture with every value covered, or refuses. The page can change meanwhile, so it is searched
 * again afterwards, and a picture counts only if everything found then was covered. */
export async function takeCovered(pageText, page, take, fullPage = false) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const revision = pageText.revision;
    if (!pageText.active) {
      const picture = await take();
      // Typed meanwhile, perhaps in another tab of the same site.
      if (revision === pageText.revision) return picture;
      continue;
    }
    let parts = [];
    let failure;
    // Another document in a frame, or a frame that moves to another process, is not in `parts`.
    let moved = false;
    const move = () => { moved = true; };
    for (const event of FRAMES) page.on(event, move);
    try {
      parts = await partsOf(page);
      // A picture of the whole page has no scrollbar, so the page is wider in it and its text can wrap elsewhere.
      if (fullPage) await parts[0].session.send('Emulation.setScrollbarsHidden', { hidden: true });
      let covered = true;
      for (const part of parts) covered &&= await part.cover(await part.pieces(pageText.contains, pageText.reach), false);
      if (!covered) continue;
      const picture = await take().catch(error => { failure = error; throw error; });
      if (revision !== pageText.revision || moved) continue;
      for (const part of parts) covered &&= await part.cover(await part.pieces(pageText.contains, pageText.reach), true);
      if (covered && !moved) return picture;
    } catch {
      // No picture at all, such as after 20 seconds: trying again would only triple the wait.
      if (failure) throw failure;
      // Not passed on: a message of the protocol can quote the page. A navigation is the usual reason.
    } finally {
      for (const event of FRAMES) page.off(event, move);
      for (const part of parts) await part.uncover();
      if (fullPage) await parts[0]?.session.send('Emulation.setScrollbarsHidden', { hidden: false }).catch(() => undefined);
      await close(parts);
    }
  }
  throw new Error(UNCHECKED);
}
