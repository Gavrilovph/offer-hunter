// Turns untrusted page markup into plain text. Nothing here runs scripts or keeps tags.
const NAMED = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…', bull: '•', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', euro: '€', copy: '©', reg: '®', trade: '™' };

const codePoint = n => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');

export const unescapeHtml = s => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (m, hex, dec, name) =>
  hex ? codePoint(parseInt(hex, 16)) : dec ? codePoint(Number(dec)) : NAMED[name.toLowerCase()] ?? m);

export function htmlToText(html) {
  return unescapeHtml(String(html ?? '')
    .replace(/<(script|style|template|svg)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/\r?\n/g, ' ')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>|<\/?(?:p|div|ul|ol|li|h[1-6]|tr|section|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ''))
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n- ?\n+/g, '\n- ')
    .replace(/\n+(?=- )/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// The first schema.org JobPosting of a page, or null.
export function jobPosting(html) {
  for (const [, json] of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(json);
      const posting = [data].flat().find(x => x?.['@type'] === 'JobPosting');
      if (posting) return posting;
    } catch { /* a broken block never hides the next one */ }
  }
  return null;
}
