// Covers the values typed by name in a picture of the page (docs/design/browser-secrets.md).
//
// The values never go into the page: a page can replace the functions that would compare them there, and a frame of
// another site would learn a value it was never given. Chromium hands over the text it has laid out and where it is.
//
// A page must not learn either whether something was found, also not from its clock. So nothing is drawn in the page.
// The boxes are painted into the finished picture, and the search begins only when everything that the page could
// notice is over, the same for every picture.
import { setImmediate as breathe, setTimeout as sleep } from 'node:timers/promises';
import { fillGrey, halve, readPng, writePng } from './png.mjs';

const ATTEMPTS = 3;
const FRAMES = ['frameattached', 'framedetached', 'framenavigated'];
const UNCHECKED = 'browser_picture_unchecked';
const TOO_LARGE = 'browser_picture_too_large';
const ZOOMED = 'browser_picture_zoomed';
// 5 MB as base64, the lowest limit for one picture that we know of a model provider.
const MAX_BYTES = 5 * 1024 * 1024 / 4 * 3;
// In pixels of the picture, for smoothed edges and places between two pixels.
const MARGIN = 2;
// A page that repeats a value without end is refused instead of searched for minutes.
const MATCHES = 200;
// As long as Playwright waits for a picture.
const ASKING_MS = 20_000;
// For both searches of all frames, so that a page with endless text keeps nobody waiting.
const SEARCH_MS = 5000;
// Letters and nodes in copies of SVG parts. A few lines of a page can ask for billions.
const COPIED = 10_000_000;
// An element up to this height is covered as a whole. In a higher one only the lines: a page that is one grey area
// helps nobody.
const LARGE = 120;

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
function shownIn({ nodes, layout, textBoxes }, strings) {
  const shown = [];
  const places = new Map(layout.nodeIndex.map((node, index) => [node, index]));
  const lines = new Map();
  textBoxes.layoutIndex.forEach((index, box) => {
    if (!lines.has(index)) lines.set(index, []);
    lines.get(index).push({ bounds: textBoxes.bounds[box], from: textBoxes.start[box], to: textBoxes.start[box] + textBoxes.length[box] });
  });
  const name = node => strings[nodes.nodeName[node]] ?? '';
  // The closest element that has a place of its own.
  const around = node => {
    while (node >= 0 && (nodes.nodeType[node] !== 1 || name(node).startsWith('::') || !places.has(node))) node = nodes.parentIndex[node];
    return layout.bounds[places.get(node)];
  };
  const listOf = node => {
    while (node >= 0 && name(node) !== 'SELECT') node = nodes.parentIndex[node];
    return node;
  };
  const add = (at, string, element, more) => { if (string) shown.push({ at, text: string, element, ...more }); };
  layout.text.forEach((string, index) => {
    const node = layout.nodeIndex[index];
    // In an SVG Chromium multiplies the size of a line by the scale twice, and the place of the text is without strokes
    // and turned letters. Only the place of the element has all of it.
    const whole = ['text', 'tspan', 'textPath', 'a'].includes(name(nodes.parentIndex[node]));
    add(node, strings[string], around(node), { own: layout.bounds[index], lines: whole ? undefined : lines.get(index), whole });
  });
  for (const { index, value } of [nodes.inputValue, nodes.textValue])
    index.forEach((node, position) => { if (places.has(node)) add(node, strings[value[position]], around(node)); });
  // Into the list, not a new one each time: a page can have 200,000 elements with one id.
  const addTo = (map, key, value) => { if (map.has(key)) map.get(key).push(value); else map.set(key, [value]); };
  const ids = new Map();
  const copies = [];
  nodes.attributes.forEach((attributes, node) => {
    const inList = ['OPTION', 'OPTGROUP'].includes(name(node));
    for (let at = 0; at < attributes.length; at += 2) {
      const [key, value] = [strings[attributes[at]], strings[attributes[at + 1]]];
      if (key === 'id') addTo(ids, value, node);
      if (name(node) === 'use' && /^(xlink:)?href$/.test(key) && value.startsWith('#')) copies.push({ node, id: value.slice(1) });
      if (places.has(node) && ['placeholder', 'alt'].includes(key)) add(node, value, around(node));
      // A closed list has a place, its options have none.
      if (inList && key === 'label' && places.has(listOf(node))) add(node, value, around(node));
    }
  });
  // Chromium tells where the copy is, but not its text.
  let copied = 0;
  const count = more => { if ((copied += more) > COPIED) throw new Error(UNCHECKED); };
  const textOf = (id, seen) => {
    if (seen.has(id)) return '';
    seen.add(id);
    let text = '';
    for (const root of ids.get(id) ?? []) {
      // In the order of the document, so all nodes inside follow.
      for (let node = root; node === root || nodes.parentIndex[node] >= root; node++) {
        const letters = nodes.nodeType[node] === 3 ? strings[nodes.nodeValue[node]] ?? '' : '';
        count(1 + letters.length);
        text += letters;
        for (const copy of copiesOf.get(node) ?? []) text += textOf(copy, seen);
      }
    }
    return text;
  };
  const copiesOf = new Map();
  for (const { node, id } of copies) addTo(copiesOf, node, id);
  const texts = new Map();
  for (const { node, id } of copies) {
    if (!places.has(node)) continue;
    if (!texts.has(id)) texts.set(id, textOf(id, new Set()));
    count(texts.get(id).length);
    add(node, texts.get(id), around(node));
  }
  nodes.nodeName.forEach((_, node) => {
    if (nodes.nodeType[node] !== 3 || places.has(node)) return;
    if (name(nodes.parentIndex[node]) !== 'OPTION') return;
    const list = listOf(node);
    if (places.has(list)) add(node, strings[nodes.nodeValue[node]], around(list));
  });
  return shown.sort((a, b) => a.at - b.at);
}

const isInside = ([x, y, width, height], [left, top, outerWidth, outerHeight]) =>
  x >= left - 1 && y >= top - 1 && x + width <= left + outerWidth + 1 && y + height <= top + outerHeight + 1;

// The rectangles [x, y, width, height] to cover for the letters [from, to) of one piece of text.
function rectangles({ element, own, lines, whole }, from, to, large) {
  const inLines = (lines ?? []).filter(line => line.from < to && line.to > from).map(({ bounds }) => bounds);
  const text = inLines.length ? inLines : own ? [own] : [];
  if (!element || (element[3] > large && text.length && !whole)) return text;
  // Text can be wider than its element.
  return [element, ...text.filter(rectangle => !isInside(rectangle, element))];
}

// Positions in a document [x, y] to positions in the view of the frame around it, both in pixels of the screen. The frame
// can be scaled or turned there: `quad` has its four corners.
const into = (quad, [width, height]) => ([x, y]) => [0, 1].map(axis =>
  quad[axis] + (quad[2 + axis] - quad[axis]) * x / width + (quad[6 + axis] - quad[axis]) * y / height);

const bounding = points => [Math.min, Math.max].flatMap(most => [0, 1].map(axis => most(...points.map(point => point[axis]))));
const corners = ([x, y, width, height]) => [[x, y], [x + width, y], [x, y + height], [x + width, y + height]];

// One process of the page: its main frame and the frames that live with it.
class Part {
  constructor(session) { this.session = session; }

  async open() {
    await this.session.send('DOM.enable');
    const { frameTree } = await this.session.send('Page.getFrameTree');
    this.main = frameTree.frame.id;
  }

  // Of all documents. A frame of the same process is a document of its own.
  async documents() {
    const { documents, strings } = await this.session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
    return documents.map(document => ({ part: this, frameId: strings[document.frameId], document, strings }));
  }

  /** The corners of a frame's content in the view of this process. Undefined if the frame is not shown, null if it is not
   * a frame of this process. */
  async quad(frameId) {
    const owner = await this.session.send('DOM.getFrameOwner', { frameId }).catch(() => null);
    if (!owner) return null;
    try {
      const { model } = await this.session.send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId });
      return model.content;
    } catch (error) {
      if (/Could not compute box model/.test(error.message)) return undefined;
      throw error;
    }
  }
}

// All that is asked from the page: its texts, and where its frames are. For every frame, whatever is in it.
async function look(parts) {
  const documents = (await Promise.all(parts.map(part => part.documents()))).flat();
  await Promise.all(documents.filter(({ frameId }) => frameId !== parts[0].main).map(async item => {
    for (const part of parts) {
      item.quad = await part.quad(item.frameId);
      if (item.quad !== null) { item.around = part.main; return; }
    }
  }));
  const { cssVisualViewport } = await parts[0].session.send('Page.getLayoutMetrics');
  const ratio = await runInMain(parts[0], scaleInPage);
  return { documents, main: parts[0].main, ratio, pinched: cssVisualViewport.scale !== 1, zoomed: cssVisualViewport.zoom !== 1 };
}

// Positions of a document in the picture, or undefined if its frame is not shown. `clip` is what the frame leaves visible.
function placer({ documents, main, ratio }, item, fullPage) {
  const steps = [];
  let clip;
  for (;;) {
    const { document } = item;
    const scroll = [document.scrollOffsetX ?? 0, document.scrollOffsetY ?? 0];
    if (item.frameId === main) {
      if (!fullPage) steps.push(([x, y]) => [x - scroll[0], y - scroll[1]]);
      break;
    }
    steps.push(([x, y]) => [x - scroll[0], y - scroll[1]]);
    if (item.quad === undefined) return undefined;
    const view = document.layout.nodeIndex.findIndex(node => document.nodes.nodeType[node] === 9);
    const size = document.layout.bounds[view]?.slice(2);
    if (!item.quad || !size) throw new Error(UNCHECKED);
    if (!size[0] || !size[1]) return undefined;
    const quad = item.quad.map(value => value * ratio);
    steps.push(into(quad, size));
    clip ??= { steps: steps.length, quad };
    // The quad is in the view of the process around the frame, so its main frame is not scrolled once more.
    if (item.around === main) {
      const { document: top } = documents.find(({ frameId }) => frameId === main);
      if (fullPage) steps.push(([x, y]) => [x + (top.scrollOffsetX ?? 0), y + (top.scrollOffsetY ?? 0)]);
      break;
    }
    const around = documents.find(({ frameId }) => frameId === item.around);
    item = { ...around, document: { ...around.document, scrollOffsetX: 0, scrollOffsetY: 0 } };
  }
  const through = (points, from) => points.map(point => steps.slice(from).reduce((at, step) => step(at), point));
  const edge = clip && bounding(through([0, 2, 4, 6].map(at => clip.quad.slice(at, at + 2)), clip.steps));
  return rectangle => {
    const box = bounding(through(corners(rectangle), 0));
    return edge ? [Math.max(box[0], edge[0]), Math.max(box[1], edge[1]), Math.min(box[2], edge[2]), Math.min(box[3], edge[3])] : box;
  };
}

/** The boxes [left, top, right, bottom] in the picture that cover all values. */
async function boxes(seen, pageText, until, fullPage) {
  const result = [];
  for (const item of seen.documents) {
    const shown = shownIn(item.document, item.strings);
    let length = 0;
    for (const piece of shown) { piece.start = length; length += piece.text.length; }
    const found = await stretches(shown.map(({ text }) => text).join(''), pageText.contains, pageText.reach, until);
    const place = found.length && placer(seen, item, fullPage);
    if (!place) continue;
    for (const [from, to] of found) {
      for (const piece of shown) {
        if (piece.start >= to || piece.start + piece.text.length <= from) continue;
        for (const rectangle of rectangles(piece, from - piece.start, to - piece.start, LARGE * seen.ratio)) {
          const box = place(rectangle);
          if (box[0] < box[2] && box[1] < box[3]) result.push(box);
        }
      }
    }
  }
  return result;
}

const isCovered = (box, all) => all.some(other => box[0] >= other[0] - 1 && box[1] >= other[1] - 1 && box[2] <= other[2] + 1 && box[3] <= other[3] + 1);

// Chromium drops the scrollbar for a picture beyond the view. The page is wider then and its text can wrap elsewhere, so
// it goes before anything is looked at. In an isolated world: `globalThis` there is not the page's. A list, because two
// pictures can be taken at the same time.
function hideScrollbarInPage() {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync('html { scrollbar-width: none !important }');
  (globalThis.sheets ??= []).push(sheet);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}

function showScrollbarInPage() {
  const sheet = globalThis.sheets?.pop();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets].filter(item => item !== sheet);
}

// Not from the widths of the window, which Chromium gives as whole numbers: at a scale of 1.25 a box 40,000 pixels down the
// page would be 20 pixels beside its text.
const scaleInPage = () => devicePixelRatio;

async function runInMain({ session, main }, functionToRun) {
  // The same name gives the same world, also to another connection. Chromium keeps each as long as the frame.
  const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId: main, worldName: 'agenthub-picture' });
  const { exceptionDetails, result } = await session.send('Runtime.callFunctionOn', { functionDeclaration: functionToRun.toString(), executionContextId });
  if (exceptionDetails) throw new Error(UNCHECKED);
  return result.value;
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

// A page that is busy or has a dialog open does not answer. Then the work goes on alone, and cleans up when it does.
async function inTime(work, limit) {
  const timer = new AbortController();
  let late = false;
  const end = sleep(limit, undefined, { signal: timer.signal }).then(() => {
    late = true;
    throw Object.assign(new Error('The page does not answer'), { name: 'TimeoutError' });
  });
  try { return await Promise.race([work(() => late), end]); }
  finally { timer.abort(); }
}

// Undefined if the browser does not say it. The error of the picture itself says more, so that one comes first.
const zoomOf = async part => (await part?.session.send('Page.getLayoutMetrics').catch(() => undefined))?.cssVisualViewport.zoom;

// Nothing was typed, so nothing is looked for. But without the style Chromium cuts off the right edge, and the scrollbar
// does not come back to the person's view (#1183).
async function takePlain(page, take, fullPage, isLate) {
  let part;
  let hidden = false;
  try {
    part = new Part(await page.context().newCDPSession(page));
    await part.open();
    if (fullPage) {
      hidden = true;
      await runInMain(part, hideScrollbarInPage);
    }
  } catch { /* Without the sheet only the edge is missing. The zoom is asked for below, and the picture's own error says more. */ }
  // Nobody waits for it any more, and it would hold up the next one.
  try {
    const before = await zoomOf(part);
    if (isLate()) return undefined;
    const picture = await take();
    // Playwright cuts a picture of a page that the person zoomed at the wrong place: at 150 % the right and the lower
    // third are missing, and nothing shows it.
    const zooms = [before, await zoomOf(part)];
    if (zooms.some(zoom => zoom !== undefined && zoom !== 1)) throw new Error(ZOOMED);
    if (zooms.includes(undefined)) throw new Error(UNCHECKED);
    return picture;
  }
  finally {
    if (hidden) await runInMain(part, showScrollbarInPage).catch(() => undefined);
    if (part) await close([part]);
  }
}

/** Takes the picture with every value covered, or refuses. The page can change meanwhile, so it is looked at before and
 * after, and a picture counts only if everything found afterwards was in the same place before. */
export async function takeCovered(pageText, page, take, fullPage = false, clip = undefined, limit = ASKING_MS) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const revision = pageText.revision;
    if (!pageText.active) {
      const picture = await inTime(isLate => takePlain(page, take, fullPage, isLate), limit);
      // Typed meanwhile, perhaps in another tab of the same site.
      if (revision === pageText.revision) return picture;
      continue;
    }
    let parts = [];
    let picture;
    let failure;
    let before;
    let after;
    let hidden = false;
    let late = false;
    // Another document in a frame, or a frame that moves to another process, is not in `parts`. This, a new value and
    // another scale are the only reasons to try again: trying again because something was found would tell the page so.
    let moved = false;
    const move = () => { moved = true; };
    for (const event of FRAMES) page.on(event, move);
    const ask = async () => {
      try {
        parts = await partsOf(page);
        await Promise.all(parts.map(part => part.open()));
        if (late) return;
        if (fullPage) {
          hidden = true;
          await runInMain(parts[0], hideScrollbarInPage);
        }
        before = await look(parts);
        if (late) return;
        // Only PNG can be painted into without loss and without a library.
        picture = await take('png').catch(error => { failure = error; });
        after = await look(parts);
      } catch {
        // Not passed on: a message of the protocol can quote the page. A navigation is the usual reason, and its event can
        // come after the error.
        after = undefined;
        if (!late) await sleep(100);
      } finally {
        for (const event of FRAMES) page.off(event, move);
        if (hidden) await runInMain(parts[0], showScrollbarInPage).catch(() => undefined);
        await close(parts);
      }
    };
    await inTime(ask, limit).catch(error => {
      late = true;
      throw error;
    });
    // No picture at all, such as after 20 seconds: trying again would only triple the wait.
    if (failure) throw failure;
    if (moved || revision !== pageText.revision) continue;
    if (!after) break;
    // The places in the page can be the same at every scale, so nothing else shows that it changed.
    if (before.ratio !== after.ratio) continue;
    if (after.zoomed) throw new Error(ZOOMED);
    try { return await next(() => paint(picture, before, after, pageText, fullPage, clip)); }
    catch (error) {
      if (error.message === TOO_LARGE) throw new Error(TOO_LARGE);
      break;
    }
  }
  throw new Error(UNCHECKED);
}

// One after the other, because a picture of a long page takes a lot of memory.
let last = Promise.resolve();
const next = work => {
  const result = last.then(work);
  last = result.catch(() => undefined);
  return result;
};

// From here on nothing touches the page. But a page can notice on its clock that the machine is busy, so the picture is
// taken apart and put together again also when there is nothing to cover, and when it will be refused.
async function paint(picture, before, after, pageText, fullPage, clip) {
  const until = performance.now() + SEARCH_MS;
  const covered = await places(before, after, pageText, until, fullPage).catch(() => undefined);
  const image = await readPng(picture);
  // The places are those in the whole page, the picture can be a part of it.
  const above = (clip?.y ?? 0) * before.ratio;
  for (const [left, top, right, bottom] of covered ?? [])
    fillGrey(image, [left - MARGIN, top - above - MARGIN, right + MARGIN, bottom - above + MARGIN]);
  let file = await writePng(image);
  // PNG is large for photos. Half the size can still be read, and a model makes a large picture smaller anyway.
  for (let step = 0; file.length > MAX_BYTES; step++) {
    if (step === 2) throw new Error(covered ? TOO_LARGE : UNCHECKED);
    file = await writePng(await halve(await readPng(file)));
  }
  if (!covered) throw new Error(UNCHECKED);
  return file;
}

async function places(before, after, pageText, until, fullPage) {
  const covered = await boxes(before, pageText, until, fullPage);
  const again = await boxes(after, pageText, until, fullPage);
  if (!again.every(box => isCovered(box, covered)) || (covered.length && (before.pinched || after.pinched))) throw new Error(UNCHECKED);
  return covered;
}
