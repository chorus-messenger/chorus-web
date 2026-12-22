import test from 'node:test';
import assert from 'node:assert/strict';
import { htmlToText, sanitizeMailHtml } from './mailtext.js';
import { parseMeta } from './linkpreview.js';

test('präparierte Mails und Seiten halten den Server nicht auf', () => {
  for (const u of ['<svg ', '<img ', '<!--', '<a href="https://x">', '<script>', '<style ', '<div style="display:none">', '<blockquote>', '<p style="', '<meta ', '<title', '<title>', '<div class="', ' onx=', '<']) {
    const h = u.repeat(Math.ceil(600_000 / u.length));
    for (const [n, f] of [['text', () => htmlToText(h)], ['html', () => sanitizeMailHtml(h)], ['meta', () => parseMeta(h, 'https://x.de')]] as const) {
      const t = performance.now(); f(); const ms = performance.now() - t;
      assert.ok(ms < 1500, `${n} ${JSON.stringify(u)}: ${ms.toFixed(0)} ms`);
    }
  }
});

test('normale Mails bleiben, wie sie waren', () => {
  const h = '<html><head><title>T</title><style>p{color:red}</style></head><body><!-- x --><p title="a < b">Hallo <b>Welt</b> 1 &lt; 2</p><div style="display:none">weg</div><a href="https://x.de/a">hier</a><ul><li>eins<li>zwei</ul><blockquote>alt</blockquote></body></html>';
  assert.equal(htmlToText(h), 'Hallo Welt 1 < 2\nhier\n• eins\n• zwei');
  const s = sanitizeMailHtml(h);
  assert.match(s, /<style>p\{color:red\}<\/style>/);
  assert.match(s, /<p title="a < b">Hallo <b>Welt<\/b>/);
  assert.doesNotMatch(sanitizeMailHtml('<script>x</script><img src=x onerror=alert(1)><iframe src=x>'), /<script|onerror|<iframe/);
});

test('Unsinnige Zeichennummern werfen keinen Fehler', () => {
  assert.equal(htmlToText('<p>a&#99999999;b&#x41;</p>'), 'abA');
  assert.equal(parseMeta('<title>a&#99999999;b &amp; c</title>', 'https://x.de').title, 'ab & c');
});
