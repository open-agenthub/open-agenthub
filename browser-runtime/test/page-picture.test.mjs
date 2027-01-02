import assert from 'node:assert/strict';
import test from 'node:test';
import { stretches } from '../page-picture.mjs';
import { PageText } from '../page-text.mjs';

const pageText = new PageText();
pageText.remember('correct horse 9', 'a', ['https://a.example']);
pageText.remember('p@ss&word+1', 'b', ['https://b.example']);
const found = async text => (await stretches(text, pageText.contains, pageText.reach)).map(([from, to]) => text.slice(from, to));

test('finds the shortest stretch of text with a value, in every spelling and of every site', async () => {
  assert.deepEqual(await found('You typed correct horse 9, thanks'), ['correct horse 9']);
  assert.deepEqual(await found('Correct  HORSE\n9'), ['Correct  HORSE\n9']);
  assert.deepEqual(await found('correcthorse9'), ['correcthorse9']);
  assert.deepEqual(await found('x?p=p%40ss%26word%2B1&y=2'), ['p%40ss%26word%2B1']);
  assert.deepEqual(await found('<p@ss&amp;word+1>'), ['p@ss&amp;word+1']);
  assert.deepEqual(await found('correct horse 9 or p@ss&word+1 or correct horse 9'), ['correct horse 9', 'p@ss&word+1', 'correct horse 9']);
  assert.deepEqual(await found('correct horse 8 and nothing else'), []);
});

test('finds a value wherever it is in a long text', async () => {
  for (const before of [0, 1, 3900, 4085, 4096, 5000, 200_000])
    assert.deepEqual(await stretches('.'.repeat(before) + 'correct horse 9' + '.'.repeat(5000), pageText.contains, pageText.reach), [[before, before + 15]]);
});

test('a page with endless text is given up, and others get their turn meanwhile', async () => {
  let turns = 0;
  const timer = setInterval(() => turns++, 10);
  const started = performance.now();
  try {
    await assert.rejects(stretches('word '.repeat(20_000_000), pageText.contains, pageText.reach, started + 500), { message: 'browser_picture_unchecked' });
  } finally { clearInterval(timer); }
  assert.ok(performance.now() - started < 2000);
  assert.ok(turns > 5, `${turns} turns`);
});
