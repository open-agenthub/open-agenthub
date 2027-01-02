// Covers the values typed by name in a picture of the page (docs/design/browser-secrets.md).
//
// The values never go into the page: a page can replace the functions that would compare them there, and a frame of
// another site would learn a value it was never given. Chromium hands over the text it has laid out, this process
// compares, and the page's side only hears which characters of which nodes to cover.
//
// A page must not learn either whether something was found: it could write down guesses and watch. So every document
// gets the same sheet at the same time, and whether there is a picture is decided after all sheets are gone.
import { setImmediate as breathe } from 'node:timers/promises';

const ATTEMPTS = 3;
const FRAMES = ['frameattached', 'framedetached', 'framenavigated'];
const UNCHECKED = 'browser_picture_unchecked';
// A page that repeats a value without end is refused instead of searched for minutes.
const MATCHES = 200;
// For one search of all frames, so that a page with endless text keeps nobody waiting.
const SEARCH_MS = 5000;

const first = (low, high, holds) => {
  while (low < high) {
    const middle = (low + high) >> 1;
    if (holds(middle)) high = middle; else low = middle + 1;
  }
  return low;
};

/** The shortest stretches [from, to) of the text in which `contains` finds a value. Longer text never loses a match,
 * so both ends are found by halving, whatever spelling matched. `reach` is the longest spelling of a value. */
export async function stretches(text, contains, reach, until = Infinity) {
  const size = Math.max(4096, reach * 2);
  const found = [];
  for (let start = 0; start < text.length; start += size - reach) {
    // The live view and the other calls go through this process as well.
    await breathe();
    if (performance.now() > until) throw new Error(UNCHECKED);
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
  const places = new Map(layout.nodeIndex.map((node, index) => [node, index]));
  const name = node => strings[nodes.nodeName[node]] ?? '';
  const add = (node, string, more) => { if (string) shown.push({ at: node, text: string, node: nodes.backendNodeId[node], ...more }); };

  layout.text.forEach((string, index) => {
    let node = layout.nodeIndex[index];
    const text = nodes.nodeType[node] === 3;
    // A script cannot hold generated content, so its element is covered.
    while (name(node).startsWith('::')) node = nodes.parentIndex[node];
    add(node, strings[string], { index, ...text && { value: strings[nodes.nodeValue[node]] } });
  });
  for (const { index, value } of [nodes.inputValue, nodes.textValue])
    index.forEach((node, position) => { if (places.has(node)) add(node, strings[value[position]]); });
  nodes.attributes.forEach((attributes, node) => {
    if (!places.has(node)) return;
    for (let at = 0; at < attributes.length; at += 2)
      if (['placeholder', 'alt'].includes(strings[attributes[at]])) add(node, strings[attributes[at + 1]]);
  });
  nodes.nodeName.forEach((_, node) => {
    if (nodes.nodeType[node] !== 3 || places.has(node)) return;
    let parent = nodes.parentIndex[node];
    if (name(parent) !== 'OPTION') return;
    while (parent >= 0 && name(parent) !== 'SELECT') parent = nodes.parentIndex[parent];
    if (places.has(parent)) shown.push({ at: node, index: places.get(parent), text: strings[nodes.nodeValue[node]], node: nodes.backendNodeId[parent] });
  });
  return shown.map(item => ({ index: places.get(item.at), ...item })).sort((a, b) => a.at - b.at);
}

// Per document, and a frame of the same process is a document of its own.
async function search({ documents, strings }, contains, reach, until) {
  const result = [];
  for (const document of documents) {
    let length = 0;
    const shown = shownIn(document, strings).map(item => ({ ...item, start: (length += item.text.length) - item.text.length }));
    const covered = [];
    const { layout, textBoxes } = document;
    const lines = index => textBoxes.layoutIndex.flatMap((at, box) => at === index
      ? [textBoxes.bounds[box], textBoxes.start[box]] : []);
    for (const [from, to] of await stretches(shown.map(({ text }) => text).join(''), contains, reach, until)) {
      for (const { start, text, node, value, index } of shown) {
        if (start >= to || start + text.length <= from) continue;
        const where = JSON.stringify([layout.bounds[index], lines(index)]);
        // Chromium's text differs from the document's where spaces collapse or letters are transformed. Offsets count
        // in the latter: look again there, or cover the whole node.
        if (text === value) covered.push({ node, where, from: Math.max(0, from - start), to: Math.min(text.length, to - start) });
        else {
          const again = value && from >= start && to <= start + text.length ? await stretches(value, contains, reach, until) : [];
          covered.push(...again.length ? again.map(([from, to]) => ({ node, where, from, to })) : [{ node, where }]);
        }
      }
    }
    if (covered.length) result.push({ frameId: strings[document.frameId], covered });
  }
  return result;
}

// The functions below run in an isolated world of a frame. `globalThis` there is not the page's.

// Where the places are in the view now. Runs in every document, because measuring makes Chromium lay out a page earlier,
// and what observers report can depend on that.
function measureInPage(spots, ...nodes) {
  document.documentElement?.getBoundingClientRect();
  // The value of a field, and a short element as a whole. In a large one only the lines: a page that is one grey
  // area helps nobody.
  const LARGE = 120;
  globalThis.rects = spots.flatMap(({ from, to }, index) => {
    const node = nodes[index];
    if (!node?.isConnected) return [];
    const element = node.nodeType === 1 ? node : node.parentElement ?? node.getRootNode().host;
    if (element === node || element.getBoundingClientRect().height <= LARGE) return [...element.getClientRects()];
    const range = document.createRange();
    range.setStart(node, from ?? 0);
    range.setEnd(node, to ?? node.length);
    return [...range.getClientRects()];
  }).filter(({ width, height }) => width && height);
}

// Everything is measured, because a page can zoom or transform its root.
function coverInPage() {
  const create = styles => {
    const element = document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
    for (const [name, value] of Object.entries({ all: 'initial', display: 'block', position: 'absolute', 'pointer-events': 'none', ...styles }))
      element.style.setProperty(name, value, 'important');
    return element;
  };
  // On the top layer, above the page's own dialogs.
  const host = create({ left: '0', top: '0', width: '0', height: '0' });
  host.popover = 'manual';
  // As large as the document, and it clips: the host's scroll size and what lies under it are the same with and without boxes.
  const sheet = create({ left: '0', top: '0', width: '100px', height: '100px', overflow: 'clip' });
  host.attachShadow({ mode: 'closed' }).append(sheet);
  const root = document.scrollingElement ?? document.documentElement;
  const size = { width: root.scrollWidth, height: root.scrollHeight };
  const { direction, writingMode } = getComputedStyle(document.documentElement);
  const leftwards = direction === 'rtl' || writingMode === 'vertical-rl';
  const before = leftwards ? size.width - root.clientWidth : 0;
  document.documentElement.append(host);
  globalThis.cover = host;
  host.showPopover();
  const origin = sheet.getBoundingClientRect();
  const scale = { x: origin.width / 100, y: origin.height / 100 };
  const place = (element, { left, top, width, height }) => {
    for (const [name, value] of Object.entries({ left, top, width, height })) element.style.setProperty(name, value + 'px', 'important');
  };
  place(sheet, { left: -before, top: 0, ...size });
  const range = sheet.getBoundingClientRect();
  return (globalThis.rects ?? []).every(rect => {
    // Outside the document nothing can be scrolled to or pictured.
    if (rect.right <= range.left || rect.bottom <= range.top || rect.left >= range.right || rect.top >= range.bottom) return true;
    const box = create({ background: '#808080' });
    place(box, {
      left: (rect.left - origin.left) / scale.x + before, top: (rect.top - origin.top) / scale.y,
      width: rect.width / scale.x, height: rect.height / scale.y
    });
    sheet.append(box);
    const drawn = box.getBoundingClientRect();
    return ['left', 'top', 'right', 'bottom'].every(side => Math.abs(drawn[side] - rect[side]) < 1);
  });
}

function uncoverInPage() {
  const host = globalThis.cover;
  const intact = !!host?.isConnected && host.matches(':popover-open');
  host?.remove();
  if (globalThis.style) document.adoptedStyleSheets = [...document.adoptedStyleSheets].filter(sheet => sheet !== globalThis.style);
  // The world stays and the next picture uses it.
  globalThis.cover = globalThis.style = globalThis.rects = undefined;
  return intact;
}

// Chromium drops the scrollbar for a picture beyond the view. The page is wider then and its text can wrap elsewhere, so
// it goes before anything is measured.
function hideScrollbarInPage() {
  globalThis.style = new CSSStyleSheet();
  globalThis.style.replaceSync('html { scrollbar-width: none !important }');
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, globalThis.style];
}

// One process of the page: its main frame and the frames that live with it.
class Part {
  worlds = new Map();

  constructor(session, world) { Object.assign(this, { session, world }); }

  async capture() {
    this.snapshot = await this.session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
  }

  async open() {
    const { frameTree } = await this.session.send('Page.getFrameTree');
    const add = async ({ frame, childFrames = [] }) => {
      const { executionContextId } = await this.session.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: this.world });
      this.main ??= frame.id;
      this.worlds.set(frame.id, executionContextId);
      for (const child of childFrames) await add(child);
    };
    await add(frameTree);
  }

  async call(frameId, functionToRun, args = []) {
    const { result, exceptionDetails } = await this.session.send('Runtime.callFunctionOn', {
      functionDeclaration: functionToRun.toString(), executionContextId: this.worlds.get(frameId), returnByValue: true, arguments: args
    });
    if (exceptionDetails) throw new Error(UNCHECKED);
    return result.value;
  }

  /** Runs in all documents, and returns whether it worked where something was found. Another document, such as an SVG
   * file, may be unable to have a sheet. */
  async each(functionToRun) {
    const worked = await Promise.all([...this.worlds.keys()].map(async frameId =>
      await this.call(frameId, functionToRun).catch(() => false) || !this.found?.some(item => item.frameId === frameId)));
    return worked.every(Boolean);
  }

  async find(pageText, until) {
    this.found = await search(this.snapshot, pageText.contains, pageText.reach, until);
  }

  async measure() {
    for (const frameId of this.worlds.keys()) {
      const covered = this.found?.find(item => item.frameId === frameId)?.covered ?? [];
      const nodes = [];
      for (const { node } of covered) {
        const { object } = await this.session.send('DOM.resolveNode', { backendNodeId: node, executionContextId: this.worlds.get(frameId) });
        nodes.push({ objectId: object.objectId });
      }
      await this.call(frameId, measureInPage, [{ value: covered.map(({ from, to }) => ({ from, to })) }, ...nodes]);
    }
  }

  // Each place with its text and position, as Chromium gave them.
  places() {
    return this.found.flatMap(({ frameId, covered }) => covered.map(place => JSON.stringify([frameId, place])));
  }
}

async function partsOf(page, world) {
  const context = page.context();
  const parts = [new Part(await context.newCDPSession(page), world)];
  try {
    for (const frame of page.frames().slice(1)) {
      try { parts.push(new Part(await context.newCDPSession(frame), world)); }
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

// Chromium keeps an isolated world as long as the frame, even over a navigation, about 0.2 MB each. It gives the same one for
// the same name, also to another connection: reuse the free ones. Only pictures at the same time get different ones, so that none
// removes the sheet of another. Not a queue per page: each client has a page object of its own for the same page.
const worlds = new Set();

function takeWorld() {
  let number = 1;
  while (worlds.has(number)) number++;
  worlds.add(number);
  return number;
}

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
    const world = takeWorld();
    let parts = [];
    let picture;
    let failure;
    let refused = false;
    // Another document in a frame, or a frame that moves to another process, is not in `parts`. This and a new value are
    // the only reasons to try again: trying again because something was found would tell the page so.
    let moved = false;
    const move = () => { moved = true; };
    for (const event of FRAMES) page.on(event, move);
    // Until all sheets are gone, whatever goes wrong with the search only makes a note.
    const search = step => step().catch(() => { refused = true; });
    const all = async step => { if ((await Promise.all(parts.map(step))).includes(false)) refused = true; };
    try {
      parts = await partsOf(page, `agenthub-picture-${world}`);
      await all(part => part.open());
      if (fullPage) await parts[0].call(parts[0].main, hideScrollbarInPage);
      await all(part => part.capture());
      let until = performance.now() + SEARCH_MS;
      for (const part of parts) await search(() => part.find(pageText, until));
      for (const part of parts) await search(() => part.measure());
      await all(part => part.each(coverInPage));
      picture = await take().catch(error => { failure = error; });
      await all(part => part.capture());
      await all(part => part.each(uncoverInPage));
      // The page cannot notice any of this.
      until = performance.now() + SEARCH_MS;
      for (const part of refused ? [] : parts) {
        const before = new Set(part.places());
        await part.find(pageText, until);
        refused ||= !part.places().every(place => before.has(place));
      }
    } catch {
      // Not passed on: a message of the protocol can quote the page. A navigation is the usual reason, and its event can
      // come after the error.
      refused = true;
      await new Promise(resolve => setTimeout(resolve, 100));
    } finally {
      for (const event of FRAMES) page.off(event, move);
      for (const part of parts) await part.each(uncoverInPage);
      await close(parts);
      worlds.delete(world);
    }
    // No picture at all, such as after 20 seconds: trying again would only triple the wait.
    if (failure) throw failure;
    if (moved || revision !== pageText.revision) continue;
    if (refused) break;
    return picture;
  }
  throw new Error(UNCHECKED);
}
