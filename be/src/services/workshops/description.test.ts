import assert from 'node:assert/strict'
import { test } from 'node:test'
import { workshopDescription } from './description'

/** Which markup a workshop's description may carry. The WSP rows of `docs/md/test-scenarios.md`. */

test('WSP-41 the formatting a description may carry is kept as it was written', () => {
  const html =
    '<h2>Day one</h2><h3>Morning</h3><h4>Bring</h4><p>A <strong>mat</strong>, <b>water</b> &amp; <em>a</em> <i>towel</i>, <u>please</u>.<br />See you.</p>' +
    '<ul><li>Flow</li></ul><ol><li>Rest</li></ol><blockquote>Breathe</blockquote>'
  assert.equal(workshopDescription(html), html)
})

test('WSP-41 a link keeps an http, https or mailto address and always says how it is related', () => {
  const rel = 'rel="noopener noreferrer nofollow"'
  assert.equal(
    workshopDescription('<a href="https://example.test/a?b=1" target="_blank" rel="opener" onclick="x()">map</a>'),
    `<a href="https://example.test/a?b=1" ${rel}>map</a>`,
  )
  assert.equal(workshopDescription('<a href="http://example.test/">map</a>'), `<a href="http://example.test/" ${rel}>map</a>`)
  assert.equal(workshopDescription('<a href="mailto:hi@example.test">mail</a>'), `<a href="mailto:hi@example.test" ${rel}>mail</a>`)
  for (const href of ['javascript:x', 'JaVaScRiPt:x', ' javascript:x', 'java\tscript:x', '&#106;avascript:x', 'data:text/html,x', '//example.test', '/account', 'vbscript:x']) {
    const out = workshopDescription(`<a href="${href}">go</a>`)!
    assert.doesNotMatch(out, /href/, href)
    assert.match(out, />go<\/a>$/, href)
  }
})

test('WSP-41 everything else goes: other tags leave their words, scripts and styles leave nothing, and no attribute stays', () => {
  assert.equal(workshopDescription('<p class="a" style="color:red" onmouseover="x()">Hi</p>'), '<p>Hi</p>')
  assert.equal(workshopDescription('<div>Words <span>stay</span><img src="x" onerror="x()"></div>'), '<p>Words stay</p>')
  assert.equal(workshopDescription('a<script>x()</script><style>p{}</style>b'), 'ab')
  for (const html of ['<svg onload="x()"></svg>', '<iframe src="https://example.test"></iframe>', '<form action="x"><input></form>', '<!-- note -->']) {
    assert.doesNotMatch(workshopDescription(`<p>k</p>${html}`)!, /svg|iframe|form|input|note|onload/, html)
  }
})

test('WSP-45 ordinary words come back as they were typed', () => {
  for (const typed of [
    'Yin & Yang',
    'R&D, Q&A',
    '<p>Mind &amp; body &copy; caf&eacute;</p>',
    '"Rest", it\'s 5 < 6 and 7 > 3 <3',
    'Say &lt;b&gt; for bold',
    'One\n\nTwo',
    `<a href="https://example.test/?a=1&b=2" rel="noopener noreferrer nofollow">map</a>`,
  ]) {
    assert.equal(workshopDescription(typed), typed)
  }
})

test('WSP-45 lines that stood apart still do when their tag is not one a description carries', () => {
  for (const [typed, kept] of [
    ['<div>Line one</div><div>Line two</div>', '<p>Line one</p><p>Line two</p>'],
    ['<div>Line one<div>Line two</div></div>', 'Line one<p>Line two</p>'],
    ['Line one<div>Line two<p>Three</p></div>', 'Line one<br />Line two<p>Three</p>'],
    ['<div><p>One</p>\n<p>Two</p></div>', '<p>One</p>\n<p>Two</p>'],
    ['<div>One</div><div><br></div><div></div><div>Two</div>', '<p>One</p><p><br /></p><p>Two</p>'],
    ['<h1>Day one</h1>Rest', '<h2>Day one</h2>Rest'],
    ['<h5>Day one</h5>Rest', '<h4>Day one</h4>Rest'],
    ['Morning<hr>Evening', 'Morning<br />Evening'],
    ['<section>One</section><section>Two</section>', '<p>One</p><p>Two</p>'],
    ['<dl><dt>Bring</dt><dd>A mat</dd></dl>', '<p>Bring</p><p>A mat</p>'],
    [
      '<table><tbody><tr><th>Day</th><th>Time</th></tr>\n<tr><td>Sat</td><td>9am</td></tr></tbody></table>',
      '<p>Day Time</p>\n<p>Sat 9am</p>',
    ],
  ] as const) {
    assert.equal(workshopDescription(typed), kept, typed)
    assert.equal(workshopDescription(kept), kept, `${typed}, saved again`)
  }
})

test('WSP-41 no way of putting tags together leaves one that is not allowed, and what is kept is kept the same again', () => {
  const parts = [
    ...['div', 'p', 'b', 'h1', 'h5', 'ul', 'li', 'table', 'tr', 'td', 'blockquote', 'section', 'legend', 'dt', 'pre', 'button'],
    ...['script', 'style', 'iframe', 'svg', 'math', 'noscript', 'title', 'textarea', 'xmp', 'select', 'option', 'x-block', 'x-cell'],
  ].flatMap(tag => [`<${tag}>`, `</${tag}>`])
  parts.push('<', '>', '&', '&lt;', '&gt;', '"', "'", ' ', '\n', '3', '=', '/', '\uE000', 'word', 'script', '<!--', '-->', '<br>', '<hr>', '</a>')
  parts.push('<img src=x onerror=x()>', 'img src=x onerror=x()>', '<a href="javascript:x">', '<a href="https://example.test/?a=1&b">')
  const allowed =
    /^(?:[^<]|<(?=[\s\d=-])|<\/?(?:p|strong|b|em|i|u|ul|ol|li|h[234]|blockquote)>|<\/a>|<br \/>|<a(?: href="https:\/\/[^"<>]*")? rel="noopener noreferrer nofollow">)*$/
  let seed = 7
  const pick = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n
  for (let i = 0; i < 5000; i++) {
    const typed = Array.from({ length: 1 + pick(12) }, () => parts[pick(parts.length)]).join('')
    const kept = workshopDescription(typed)
    assert.match(kept ?? '', allowed, typed)
    assert.equal(workshopDescription(kept), kept, typed)
  }
})

test('WSP-41 cleaning a clean description changes nothing, and none is still none', () => {
  const once = workshopDescription('<p>5 < 6 & "7"</p><a href="https://example.test/?a=1&b=2">x</a>')
  assert.equal(workshopDescription(once), once)
  assert.equal(workshopDescription(null), null)
  assert.equal(workshopDescription(undefined), null)
  assert.equal(workshopDescription('<script>x()</script>'), null)
})
