/**
 * The markup a workshop's description may carry. An Admin types it as HTML and
 * the member app draws it as HTML, so only text formatting and plain links pass:
 * any other tag goes and leaves its words, and a script or style goes whole.
 *
 * The words themselves stay as typed, because the Admin's edit box shows this
 * back and saves it again: an `&`, or a `<` before a space, is not respelled.
 *
 * Applied when a description is saved and again wherever one is read, so a row
 * saved before the rule, or restored from an archive, is held to it too.
 */
import sanitizeHtml from 'sanitize-html'

const LINK = /^(?:https?|mailto):/i

/** Stands in for `&` while the tags are cleaned. A character reference can only ever become text. */
const AMPERSAND = '\uE000'

/** Tags that start a line of their own and are not kept: their content becomes a paragraph. */
const BLOCKS = [
  'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav', 'address', 'center', 'pre', 'figure',
  'figcaption', 'details', 'summary', 'fieldset', 'legend', 'form', 'dl', 'dt', 'dd', 'table', 'caption', 'thead',
  'tbody', 'tfoot', 'tr',
]
const KEPT_BLOCKS = 'p|ul|ol|li|h[234]|blockquote'

/** A block that holds no other, so it can be a paragraph. */
const INNERMOST = new RegExp(`<x-block>([^<]*(?:<(?!/?(?:x-block|${KEPT_BLOCKS})>)[^<]*)*)</x-block>`, 'g')
const BLOCK_EDGES = /(?<!\s)\s*<\/?x-block>(?:\s*<\/?x-block>)*\s*/g
const ENDS_A_LINE = new RegExp(`(?:^|</?(?:${KEPT_BLOCKS})>|<br />)$`)
const STARTS_A_LINE = new RegExp(`^(?:$|</?(?:${KEPT_BLOCKS})>|<br />)`)

/** The dropped blocks' marks turned into paragraphs, or into a line break where words would otherwise run together. */
function layOut(html: string): string {
  return html
    .replace(/<\/x-cell>\s*<x-cell>/g, ' ')
    .replace(/<\/?x-cell>/g, '')
    .replace(INNERMOST, (block, inner: string) =>
      /<br \/>/.test(inner) || inner.replace(/<[^>]*>/g, '').trim() ? `<p>${inner.trim()}</p>` : '<x-block>',
    )
    .replace(BLOCK_EDGES, (edges, at: number, all: string) => {
      const before = all.slice(Math.max(0, at - 20), at)
      const after = all.slice(at + edges.length, at + edges.length + 20)
      return ENDS_A_LINE.test(before) || STARTS_A_LINE.test(after) ? '' : '<br />'
    })
}

/**
 * The description as it may be stored and sent; null when nothing is left of it.
 * Cleaned twice: a paragraph made inside another is only taken apart when it is
 * read back, and what is saved must come back the same.
 */
export function workshopDescription(html: string | null | undefined): string | null {
  return cleaned(cleaned(html ?? '')) || null
}

function cleaned(html: string): string {
  const marked = sanitizeHtml(html.replaceAll(AMPERSAND, '').replaceAll('&', AMPERSAND), {
    allowedTags: [
      'p', 'br', 'strong', 'b', 'em', 'i', 'u', 'ul', 'ol', 'li', 'h2', 'h3', 'h4', 'blockquote', 'a', 'x-block', 'x-cell',
    ],
    allowedAttributes: { a: ['href', 'rel'] },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowProtocolRelative: false,
    // The text arrives escaped. A `>` opens nothing, nor does a `<` before a space or a figure.
    textFilter: text => text.replace(/&gt;/g, '>').replace(/&lt;(?=[\s\d=-])/g, '<').replace(/&quot;/g, '"'),
    transformTags: {
      a: (tagName, { href }) => ({
        tagName,
        attribs: { ...(href && LINK.test(href) ? { href } : {}), rel: 'noopener noreferrer nofollow' },
      }),
      h1: 'h2',
      h5: 'h4',
      h6: 'h4',
      hr: 'br',
      td: 'x-cell',
      th: 'x-cell',
      ...Object.fromEntries(BLOCKS.map(tag => [tag, 'x-block'])),
    },
  })
  return layOut(marked).replaceAll(AMPERSAND, '&')
}
