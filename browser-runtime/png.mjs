import { setImmediate as breathe } from 'node:timers/promises';
import { promisify } from 'node:util';
import { crc32, deflate, inflate } from 'node:zlib';

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
// The longest picture of the largest window is 42 million pixels. More would not fit next to Chromium in the pod.
const MAX_PIXELS = 50_000_000;
const TURN_MS = 10;

// Every row, but never for long: the live view, dialogs and typing go through this process as well.
async function eachRow(height, work) {
  let started = performance.now();
  for (let y = 0; y < height; y++) {
    work(y);
    if (performance.now() - started > TURN_MS) {
      await breathe();
      started = performance.now();
    }
  }
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, 'latin1');
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(data, crc32(head.subarray(4))));
  return [head, data, sum];
}

// Each row has one byte for its filter in front, as in the file, so that one buffer is enough for everything.
function unfilter(data, at, row, size, first) {
  const filter = data[at - 1];
  const above = at - row - 1;
  const end = at + row;
  if (filter > 4) throw new Error('broken PNG');
  data[at - 1] = 0;
  if (filter === 1 || (first && filter === 4)) for (let x = at + size; x < end; x++) data[x] += data[x - size];
  else if (filter === 2 && !first) for (let x = at; x < end; x++) data[x] += data[above + x - at];
  else if (filter === 3) {
    for (let x = at; x < end; x++) data[x] += ((x < at + size ? 0 : data[x - size]) + (first ? 0 : data[above + x - at])) >> 1;
  } else if (filter === 4) {
    for (let x = at; x < end; x++) {
      const up = data[above + x - at];
      if (x < at + size) { data[x] += up; continue; }
      const left = data[x - size];
      const corner = data[above + x - at - size];
      const a = Math.abs(up - corner);
      const b = Math.abs(left - corner);
      const c = Math.abs(left + up - 2 * corner);
      data[x] += a <= b && a <= c ? left : b <= c ? up : corner;
    }
  }
}

/** Reads the PNG that Chromium writes: eight bits, RGB or RGBA, not interlaced. Anything else is an error. */
export async function readPng(file) {
  if (!file.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG');
  const parts = [];
  let header;
  for (let at = 8; at < file.length;) {
    const end = at + 8 + file.readUInt32BE(at);
    const type = file.toString('latin1', at + 4, at + 8);
    if (type === 'IHDR') header = file.subarray(at + 8, end);
    if (type === 'IDAT') parts.push(file.subarray(at + 8, end));
    at = end + 4;
  }
  const [width, height, depth, color, , , interlaced] = [header.readUInt32BE(0), header.readUInt32BE(4), ...header.subarray(8)];
  if (depth !== 8 || ![2, 6].includes(color) || interlaced || width * height > MAX_PIXELS) throw new Error('unknown PNG');
  const size = color === 6 ? 4 : 3;
  const row = width * size;
  const length = (row + 1) * height;
  const data = await promisify(inflate)(Buffer.concat(parts), { maxOutputLength: length, chunkSize: 1 << 20 });
  if (data.length !== length) throw new Error('broken PNG');
  await eachRow(height, y => unfilter(data, y * (row + 1) + 1, row, size, y === 0));
  return { width, height, size, data };
}

/** Fills [left, top, right, bottom] with grey, as far as it is in the picture. */
export function fillGrey({ width, height, size, data }, [left, top, right, bottom]) {
  const inside = (value, most) => Math.min(most, Math.max(0, value));
  const from = inside(Math.floor(left), width);
  const to = inside(Math.ceil(right), width);
  if (from >= to) return;
  const line = Buffer.alloc((to - from) * size, 128);
  if (size === 4) for (let at = 3; at < line.length; at += 4) line[at] = 255;
  for (let y = inside(Math.floor(top), height); y < inside(Math.ceil(bottom), height); y++)
    line.copy(data, y * (width * size + 1) + 1 + from * size);
}

/** Half as wide and high: the mean of four pixels each. */
export async function halve({ width, height, size, data }) {
  const half = { width: width >> 1, height: height >> 1, size };
  const row = width * size + 1;
  const to = half.width * size + 1;
  half.data = Buffer.alloc(to * half.height);
  await eachRow(half.height, y => {
    for (let x = 0; x < half.width; x++) {
      const from = y * 2 * row + 1 + x * 2 * size;
      for (let part = 0; part < size; part++)
        half.data[y * to + 1 + x * size + part] = (data[from + part] + data[from + size + part] + data[from + row + part] + data[from + row + size + part] + 2) >> 2;
    }
  });
  return half;
}

/** The file. Uses up the picture: it is filtered in place. */
export async function writePng({ width, height, size, data }) {
  const row = width * size + 1;
  // The difference to the row above: much smaller than the pixels themselves, and no search for the best filter. From the
  // last row, because each needs the one above it unchanged.
  await eachRow(height, index => {
    const at = (height - 1 - index) * row;
    data[at] = at ? 2 : 0;
    if (at) for (let x = at + 1; x < at + row; x++) data[x] -= data[x - row];
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = size === 4 ? 6 : 2;
  const packed = await promisify(deflate)(data, { chunkSize: 1 << 20 });
  return Buffer.concat([SIGNATURE, ...chunk('IHDR', header), ...chunk('IDAT', packed), ...chunk('IEND', Buffer.alloc(0))]);
}
