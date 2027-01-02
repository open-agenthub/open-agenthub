import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { fillGrey, halve, readPng, writePng } from '../png.mjs';

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  size.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, sum]);
};

// Writes each row with the filter of its number, straight from the PNG specification.
function encode(width, height, size, pixels, { depth = 8, interlaced = 0, parts = 1 } = {}) {
  const row = width * size;
  const raw = Buffer.alloc((row + 1) * height);
  const at = (x, y) => x < 0 || y < 0 ? 0 : pixels[y * row + x];
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (row + 1)] = y % 5;
    for (let x = 0; x < row; x++) {
      const [a, b, c] = [at(x - size, y), at(x, y - 1), x < size ? 0 : at(x - size, y - 1)];
      const p = a + b - c;
      const [pa, pb, pc] = [a, b, c].map(value => Math.abs(p - value));
      const guess = [0, a, b, Math.floor((a + b) / 2), pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      raw[y * (row + 1) + 1 + x] = at(x, y) - guess;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([depth, size === 4 ? 6 : 2, 0, 0, interlaced], 8);
  const data = deflateSync(raw);
  const step = Math.ceil(data.length / parts);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('tEXt', Buffer.from('a\0b')),
    ...Array.from({ length: parts }, (_, index) => chunk('IDAT', data.subarray(index * step, (index + 1) * step))), chunk('IEND', Buffer.alloc(0))]);
}

// Without the filter byte in front of each row.
const pixelsOf = ({ width, height, size, data }) => Buffer.concat(Array.from({ length: height }, (_, y) =>
  data.subarray(y * (width * size + 1) + 1, (y + 1) * (width * size + 1))));
const noise = length => Buffer.from(Array.from({ length }, (_, index) => (index * index * 31 + index * 7) % 256));

test('reads every filter, and writes what it can read', async () => {
  for (const size of [3, 4]) {
    const pixels = noise(13 * 11 * size);
    const image = await readPng(encode(13, 11, size, pixels, { parts: 3 }));
    assert.deepEqual([image.width, image.height, image.size], [13, 11, size]);
    assert.ok(pixelsOf(image).equals(pixels));
    assert.ok(pixelsOf(await readPng(await writePng(image))).equals(pixels));
  }
});

test('fills whole pixels, only inside the picture', async () => {
  for (const size of [3, 4]) {
    const image = { width: 10, height: 10, size, data: Buffer.alloc((10 * size + 1) * 10) };
    fillGrey(image, [2.9, 7.2, 4.1, 99]);
    fillGrey(image, [-5, -5, 1, 1]);
    fillGrey(image, [20, 2, 30, 4]);
    const pixels = pixelsOf(image);
    const grey = [];
    for (let at = 0; at < 100; at++) if (pixels[at * size] === 128) grey.push([at % 10, Math.floor(at / 10)].join());
    assert.deepEqual(grey, ['0,0', '2,7', '3,7', '4,7', '2,8', '3,8', '4,8', '2,9', '3,9', '4,9']);
    if (size === 4) assert.equal(pixels[3], 255, 'not transparent');
  }
});

test('halves to the mean of four pixels', async () => {
  const image = await readPng(encode(5, 4, 3, Buffer.from(Array.from({ length: 60 }, (_, index) => Math.floor(index / 15) * 20 + Math.floor(index % 15 / 3) * 4 + index % 3))));
  const half = await halve(image);
  assert.deepEqual([half.width, half.height], [2, 2]);
  assert.deepEqual([...pixelsOf(half)], [12, 13, 14, 20, 21, 22, 52, 53, 54, 60, 61, 62]);
});

test('others get their turn while a large picture is worked on', async () => {
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
  const size = 3;
  const image = { width: 2560, height: 8000, size, data: Buffer.alloc((2560 * size + 1) * 8000, 7) };
  await writePng(await halve(await readPng(await writePng(image))));
  clearInterval(timer);
  assert.ok(longest < 150, `${longest} ms`);
});

test('refuses what it does not know', async () => {
  const pixels = noise(4 * 4 * 3);
  await assert.rejects(readPng(Buffer.from('ffd8ffe000104a464946', 'hex')));
  await assert.rejects(readPng(encode(4, 4, 3, pixels, { depth: 16 })));
  await assert.rejects(readPng(encode(4, 4, 3, pixels, { interlaced: 1 })));
  await assert.rejects(readPng(encode(4, 5, 3, pixels).subarray(0, 60)));
});
