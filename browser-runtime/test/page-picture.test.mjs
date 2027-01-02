import assert from 'node:assert/strict';
import test from 'node:test';
import { stretches } from '../page-picture.mjs';
import { PageText } from '../page-text.mjs';

const pageText = new PageText();
pageText.remember('correct horse 9', 'a', ['https://a.example']);
pageText.remember('p@ss&word+1', 'b', ['https://b.example']);
const found = text => stretches(text, pageText.contains, pageText.reach).map(([from, to]) => text.slice(from, to));

test('finds the shortest stretch of text with a value, in every spelling and of every site', () => {
  assert.deepEqual(found('You typed correct horse 9, thanks'), ['correct horse 9']);
  assert.deepEqual(found('Correct  HORSE\n9'), ['Correct  HORSE\n9']);
  assert.deepEqual(found('correcthorse9'), ['correcthorse9']);
  assert.deepEqual(found('x?p=p%40ss%26word%2B1&y=2'), ['p%40ss%26word%2B1']);
  assert.deepEqual(found('<p@ss&amp;word+1>'), ['p@ss&amp;word+1']);
  assert.deepEqual(found('correct horse 9 or p@ss&word+1 or correct horse 9'), ['correct horse 9', 'p@ss&word+1', 'correct horse 9']);
  assert.deepEqual(found('correct horse 8 and nothing else'), []);
});

test('finds a value wherever it is in a long text', () => {
  for (const before of [0, 1, 3900, 4085, 4096, 5000, 200_000])
    assert.deepEqual(stretches('.'.repeat(before) + 'correct horse 9' + '.'.repeat(5000), pageText.contains, pageText.reach), [[before, before + 15]]);
});
