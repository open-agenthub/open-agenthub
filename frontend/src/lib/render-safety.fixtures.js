// Standard sanitiser test inputs (#748), shared by the unit tests and the Chromium proof in
// tests/RenderSafetyProof. Each payload, if it ever ran, would set window.__xss to its own id, so
// a proof only has to read one global after rendering to tell that nothing executed.
const run = id => `window.__xss=${JSON.stringify(id)}`

export const XSS_PAYLOADS = [
  ['script', `<script>${run('script')}</script>`],
  ['img-onerror', `<img src=x onerror="${run('img-onerror')}">`],
  ['svg-onload', `<svg onload="${run('svg-onload')}"></svg>`],
  ['svg-script', `<svg><script>${run('svg-script')}</script></svg>`],
  ['iframe-srcdoc', `<iframe srcdoc="<script>parent.${run('iframe-srcdoc')}</script>"></iframe>`],
  ['body-onload', `<body onload="${run('body-onload')}">`],
  ['details-ontoggle', `<details open ontoggle="${run('details-ontoggle')}">x</details>`],
  ['style-attr', `<p style="background:url(javascript:${run('style-attr')})">x</p>`],
  ['object-data', `<object data="javascript:${run('object-data')}"></object>`],
  ['a-javascript', `<a href="javascript:${run('a-javascript')}">click</a>`],
  ['md-link-javascript', `[click](javascript:${run('md-link-javascript')})`],
  ['md-link-data', `[click](data:text/html,<script>${run('md-link-data')}</script>)`],
  ['md-link-vbscript', `[click](vbscript:msgbox(1))`],
  ['md-link-quote-breakout', `[click](https://example.com/" onmouseover="${run('md-link-quote-breakout')})`],
  ['md-link-text-html', `[<img src=x onerror=${run('md-link-text-html')}>](https://example.com)`],
  ['md-image-onerror', `![x" onerror="${run('md-image-onerror')}](https://example.com/x.png)`],
  ['md-emphasis-in-href', `[t](https://example.com/(*a) *b" onfocus=${run('md-emphasis-in-href')} autofocus x*`],
  ['md-table-cell', `| a |\n|---|\n| <img src=x onerror=${run('md-table-cell')}> |`],
  ['md-heading', `# <img src=x onerror=${run('md-heading')}>`],
  ['md-list', `- <img src=x onerror=${run('md-list')}>\n- [x] <svg onload=${run('md-list')}>`],
  ['md-quote', `> <img src=x onerror=${run('md-quote')}>`],
  ['md-code-span', '`<img src=x onerror=' + run('md-code-span') + '>`'],
  ['md-fence', '```html\n<script>' + run('md-fence') + '</script>\n```'],
  ['nul-sentinel', `\u00000\u0000<img src=x onerror=${run('nul-sentinel')}>`],
  ['entity-encoded', `&lt;img src=x onerror=${run('entity-encoded')}&gt;`],
  ['mixed-case', `<ScRiPt>${run('mixed-case')}</sCrIpT>`],
  ['noscript-mxss', `<noscript><p title="</noscript><img src=x onerror=${run('noscript-mxss')}>">`],
  ['math-mxss', `<math><mtext><table><mglyph><style><img src=x onerror=${run('math-mxss')}>`]
]

// Diagram sources whose only interesting effect would be script: click callbacks and links,
// HTML in labels, a directive trying to lower the security level, and markup in every text slot.
export const MERMAID_PAYLOADS = [
  ['mmd-click-callback', `graph TD\n  A[start] --> B\n  click A call alert(1)\n  click B "javascript:${run('mmd-click-callback')}"`],
  ['mmd-click-href', `graph TD\n  A --> B\n  click A href "javascript:${run('mmd-click-href')}" "x"`],
  ['mmd-html-label', `graph TD\n  A["<img src=x onerror=${run('mmd-html-label')}>"] --> B["<script>${run('mmd-html-label')}</script>"]`],
  ['mmd-init-loose', `%%{init: {"securityLevel": "loose", "startOnLoad": true}}%%\ngraph TD\n  A["<img src=x onerror=${run('mmd-init-loose')}>"] --> B\n  click A call ${run('mmd-init-loose')}`],
  ['mmd-sequence', `sequenceDiagram\n  Alice->>Bob: <img src=x onerror=${run('mmd-sequence')}>\n  Note over Alice: <svg onload=${run('mmd-sequence')}>`],
  ['mmd-class-link', `classDiagram\n  class A\n  link A "javascript:${run('mmd-class-link')}"\n  callback A "callbackFunction"`],
  ['mmd-style-injection', `graph TD\n  A --> B\n  style A fill:#f9f;}</style><img src=x onerror=${run('mmd-style-injection')}>`],
  ['mmd-markdown-string', 'graph TD\n  A["`<img src=x onerror=' + run('mmd-markdown-string') + '>`"] --> B']
]

// A file the agent saves under Files. Each is previewed by the kind its MIME type maps to.
export const FILE_PAYLOADS = [
  ['file-svg-script', 'image/svg+xml',
    `<svg xmlns="http://www.w3.org/2000/svg" onload="${run('file-svg-script')}"><script>${run('file-svg-script')}</script><rect width="10" height="10"/></svg>`],
  ['file-md', 'text/markdown', XSS_PAYLOADS.map(([, payload]) => payload).join('\n\n')],
  ['file-txt', 'text/plain', `<script>${run('file-txt')}</script>`],
  ['file-pdf-html', 'application/pdf', `<html><script>${run('file-pdf-html')}</script></html>`],
  ['file-png-html', 'image/png', `<html><script>${run('file-png-html')}</script></html>`]
]
