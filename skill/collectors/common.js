// Shared by every collector: search terms, the title check and reading pages until the scan window is covered.
import { norm, termRegex } from '../scripts/text.js';
import { PageError, SourceStopped } from './http.js';

const SPELLINGS = {
  frontend: ['frontend', 'front-end', 'front end'],
  фронтенд: ['фронтенд', 'фронт-енд', 'фронтэнд'],
};
const words = s => norm(s).toLowerCase().match(/[\p{L}\p{N}+#]+/gu) || [];

// «Vue.js Developer» is inside the results for «vue», so one request answers both planned queries.
export function groupQueries(queries) {
  const broadFirst = [...queries].sort((a, b) => words(a.key).length - words(b.key).length);
  const groups = [];
  for (const query of broadFirst) {
    const own = new Set(words(query.key));
    const broader = groups.find(g => words(g.term).every(w => own.has(w)));
    if (broader) broader.queries.push(query);
    else groups.push({ term: query.key, queries: [query] });
  }
  return groups;
}

export const spellings = term => SPELLINGS[term.toLowerCase()] || [term];

// Full-text search returns every page that mentions the word, so the title decides.
// The start of a word is enough: «фронтендер», «VueJS».
export function titleMatcher(queries) {
  const escaped = groupQueries(queries).flatMap(g => spellings(g.term)).map(s => norm(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${escaped.join('|')})`, 'iu');
  return title => re.test(norm(title));
}

export const mentionsAny = (text, terms = []) => terms.some(t => termRegex(t).test(norm(text)));

const sinceOf = queries => queries.map(q => q.since).sort()[0];
const later = (a, b) => (a == null ? b : b == null ? a : typeof a === 'number' ? Math.max(a, b) : a > b ? a : b);

/**
 * Runs the requests of one source and describes the coverage of every planned query.
 * walk = { queries, read(page, since) -> { items, more }, ordered? }; item = { id, record | null, mark, old }.
 * Newest first, so an old last item ends the walk. `ordered: false` = the site does not keep that order.
 * `record: null` = read but not a vacancy for this profile, `old` = outside the scan window.
 */
export async function runWalks(walks, limit) {
  const records = new Map(), coverage = new Map();
  const skipped = new Set();
  let pages = 0, stopped = null;
  for (const { queries, read, ordered = true } of walks) {
    let status = 'checked', reason = null, watermark = null, page = 0;
    const since = sinceOf(queries);
    try {
      if (stopped) throw stopped;
      for (; ; page++) {
        if (page === limit) { status = 'partial'; reason = `прочитаны только первые страницы (${limit})`; break; }
        const { items, more } = await read(page, since);
        pages++;
        for (const item of items) {
          if (item.old) continue;
          watermark = later(watermark, item.mark);
          if (item.record) records.set(item.record.source_vacancy_id, records.get(item.record.source_vacancy_id) || item.record);
          else skipped.add(item.id ?? item.mark);
        }
        if (!more || !items.length || (ordered && items.at(-1).old)) break;
      }
    } catch (e) {
      if (!(e instanceof PageError)) throw e;
      if (e instanceof SourceStopped) stopped = e;
      status = page ? 'partial' : 'unavailable';
      reason = e.message;
    }
    for (const { key } of queries) {
      const before = coverage.get(key);
      // Several requests can serve one query: it is checked only when all of them are.
      const worse = before && before.status !== 'checked' ? before : { status, reason };
      const mixed = before && before.status !== status;
      coverage.set(key, { key, status: mixed ? 'partial' : worse.status, reason: worse.reason ?? reason, watermark: later(before?.watermark, watermark) });
    }
  }
  return { vacancies: [...records.values()], queries: [...coverage.values()], pages, skipped: skipped.size, stopped: stopped?.message ?? null };
}

export const isoOrNull = value => {
  const ms = typeof value === 'number' ? value * 1000 : Date.parse(value ?? '');
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
