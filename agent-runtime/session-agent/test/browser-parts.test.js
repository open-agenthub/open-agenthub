'use strict';
// #1204: a long page comes in parts, and the answer says how many there are.
const assert = require('node:assert/strict');
const test = require('node:test');
const { connect } = require('./browser-server');

test('browser_screenshot says which part it is, and nothing of the page', async () => {
  let value;
  await connect('Interactive', (request, body) => {
    if (!request.url.endsWith('/page')) return { status: 200, value: {} };
    return { status: 200, value: body.action === 'open' ? { clientId: 'c1', pageVersion: 3 } : { value } };
  }, async (client, requests) => {
    const shot = async (given, args) => {
      value = given;
      const { content, isError } = await client.callTool({ name: 'browser_screenshot', arguments: args });
      return { kinds: content.map(({ type }) => type), text: content.find(({ type }) => type === 'text')?.text, isError, asked: requests.at(-1).body };
    };
    const picture = { data: 'aGk=', mimeType: 'image/png' };
    const [view, first, last, short, none] = [
      await shot(picture, {}),
      await shot({ ...picture, part: 1, parts: 3 }, { fullPage: true }),
      await shot({ ...picture, part: 3, parts: 3 }, { fullPage: true, part: 3 }),
      await shot(picture, { fullPage: true }),
      await shot({ part: 4, parts: 3 }, { fullPage: true, part: 4 })
    ];
    assert.deepEqual(view.kinds, ['image']);
    assert.equal(view.asked.part, undefined);
    assert.deepEqual(first.kinds, ['image', 'text']);
    assert.equal(first.asked.part, 1);
    assert.equal(first.text, 'Part 1 of 3 of the page. Ask for part 2 to see more.');
    assert.equal(last.text, 'Part 3 of 3 of the page.');
    assert.deepEqual(short.kinds, ['image']);
    assert.equal(none.isError, true);
    assert.deepEqual(JSON.parse(none.text), { error: 'browser_part_missing', message: 'The page has 3 parts now.' });

    const old = await shot(picture, { fullPage: true, part: 2 });
    assert.deepEqual([old.isError, old.kinds, JSON.parse(old.text).error], [true, ['text'], 'browser_parts_unknown']);

    const before = requests.length;
    const view2 = await client.callTool({ name: 'browser_screenshot', arguments: { part: 2 } });
    assert.equal(view2.isError, true);
    assert.match(view2.content[0].text, /Set fullPage to true/);
    assert.equal(requests.length, before);
  });
});
