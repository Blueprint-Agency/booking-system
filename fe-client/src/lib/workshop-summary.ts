/**
 * A workshop's description as one plain line, for its card in the list. The
 * description is HTML: its tags go first and its character references are read
 * after, once each, so words that spell a tag stay words. The answer is text,
 * to be drawn as text and never as HTML.
 */

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  ndash: "–", mdash: "—", hellip: "…", bull: "•", middot: "·", deg: "°", times: "×",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  copy: "©", reg: "®", trade: "™", frac12: "½", euro: "€", pound: "£",
  aacute: "á", agrave: "à", acirc: "â", auml: "ä", atilde: "ã", ccedil: "ç", eacute: "é", egrave: "è", ecirc: "ê",
  iacute: "í", ntilde: "ñ", oacute: "ó", ouml: "ö", uacute: "ú", uuml: "ü",
};

function character(reference: string, body: string): string {
  if (!body.startsWith("#")) return Object.hasOwn(NAMED, body) ? NAMED[body] : reference;
  const code = /^#x/i.test(body) ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
  return code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : reference;
}

/** The first sentence, cut to 160 characters; "" when there is no description. */
export function workshopSummary(html: string | null): string {
  if (!html) return "";
  const text = html
    // A tag opens with a letter or a slash: "5 < 6" is words.
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,9});/gi, character)
    .replace(/\s+/g, " ")
    .trim();
  const line = text.split(/[.!?]/).find(Boolean) ?? text;
  return line.length > 160 ? line.slice(0, 157).trimEnd() + "…" : line;
}
