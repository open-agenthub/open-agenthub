// Use the packaged extractor so the check includes both the parser and the selector.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const entry = join(process.argv[2], 'dist/extensions/web-readability/web-content-extractor.js');
const { createReadabilityWebContentExtractor } = await import(pathToFileURL(entry));
const reader = createReadabilityWebContentExtractor();
for (const extractMode of ['text', 'markdown']) {
  for (const tag of ['article', 'main', 'section']) {
    const html = `<!doctype html><html><head><title>Quarterly report</title></head>
      <body><${tag}><h1>Quarterly report</h1>
      <p>Delivery time is five days. <b>First item</b> and <a href="/news">next item</a>.</p>
      <ul><li>Weekly</li><li>Monthly</li></ul></${tag}></body></html>`;
    const result = await reader.extract({ url: 'https://example.com/', extractMode, html });
    assert.equal(result?.title, 'Quarterly report');
    assert.match(result.text, /Delivery time is five days/);
    assert.match(result.text, /Monthly/);
    console.log(JSON.stringify(result));
  }
}
