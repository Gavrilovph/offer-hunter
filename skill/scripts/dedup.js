import { linkedinJobId, sourceIdOf } from './normalize.js';
import { sha256 } from './storage.js';

// ---------- normalisation helpers ----------

export const normText = s => (s || '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
  .replace(/[«»"“”„'‘’`\-–—\/\\|()[\],.:;!?]/g, ' ').replace(/\s+/g, ' ').trim();

const LEGAL_FORMS = ['ооо', 'оао', 'зао', 'пао', 'ао', 'нко', 'ип', 'тоо', 'inc', 'ltd', 'llc', 'llp', 'gmbh', 'ag', 'se', 'sa', 'bv', 'corp', 'co', 'plc', 'limited'];
const LEGAL_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${LEGAL_FORMS.join('|')})(?![\\p{L}\\p{N}])`, 'gu');
export const normCompany = s => normText(s).replace(LEGAL_RE, ' ').replace(/\s+/g, ' ').trim();

const TRACKING_PARAMS = /^(utm_.*|gclid|fbclid|yclid|msclkid|_openstat|mc_cid|mc_eid|ref|ref_src|referrer|from|hhtmfrom|hhtmfromlabel|trk|trackingid|refid|igshid|si|xtor)$/i;

// Display URL: same link without tracking parameters (scheme, host and path untouched).
export function stripTracking(u) {
  const p = new URL(u);
  for (const k of [...p.searchParams.keys()]) if (TRACKING_PARAMS.test(k)) p.searchParams.delete(k);
  return p.toString();
}

// Identity key: strips only known tracking parameters; keeps meaningful query, fragment and path case.
export function normUrl(u) {
  if (!u) return '';
  try {
    const p = new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u);
    const params = [...p.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k)).sort(([a], [b]) => a.localeCompare(b));
    const query = params.length ? '?' + new URLSearchParams(params).toString() : '';
    const path = p.pathname.replace(/\/+$/, '');
    return p.host.toLowerCase().replace(/^www\./, '') + path + query + (p.hash && p.hash !== '#' ? p.hash : '');
  } catch { return String(u).trim(); }
}

function trigrams(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 2; i++) set.add(s.slice(i, i + 3));
  return set;
}
function overlap(ta, tb) {
  let inter = 0;
  ta.forEach(g => { if (tb.has(g)) inter++; });
  return (2 * inter) / (ta.size + tb.size || 1);
}
export const trigramSim = (a, b) => a && b ? overlap(trigrams(a), trigrams(b)) : 0;

// ---------- identity ----------

const HH_VACANCY_URL = /^(?:[a-z0-9-]+\.)*(?:hh\.(?:ru|kz|uz|ge|am)|rabota\.by|hh1\.az)\/vacancy\/(\d+)/;

// The key of a vacancy page on a site whose links contain the vacancy ID. Takes a normalized URL.
function pageKey(url) {
  const hh = HH_VACANCY_URL.exec(url)?.[1], linkedin = !hh && linkedinJobId('https://' + url);
  return hh ? `src:hh:${hh}` : linkedin ? `src:linkedin:${linkedin}` : null;
}

// Channels copy each other's posts. The same employer, title and complete text, links included, is the same vacancy.
// A short or an unsigned post may be a template, so it proves nothing.
const POST_KINDS = new Set(['telegram', 'threads']);
const MIN_POST_CHARS = 100;
function postKey(v) {
  const text = (v.description || '').normalize('NFKC').replace(/\s+/g, ' ').trim(), company = normCompany(v.company);
  if (!POST_KINDS.has(v.source_kind) || !company || text.length < MIN_POST_CHARS) return null;
  return 'post:' + sha256(JSON.stringify([company, normText(v.title), text]));
}

// Keys that prove "same vacancy". Shared attributes (company, title, date) never produce a key.
export function identityKeys(v) {
  const keys = [`src:${v.source_id}:${v.source_vacancy_id}`];
  const nu = normUrl(v.url);
  const page = pageKey(nu);
  if (page) keys.push(page);
  else if (nu && v.canonical_url_verified) keys.push(`url:${nu}`);
  if (v.origin?.url && v.origin.page_status === 'ok') {
    const original = normUrl(v.origin.url);
    keys.push(pageKey(original) ?? 'url:' + original);
  }
  const post = postKey(v);
  if (post) keys.push(post);
  if (v.ats_requisition_id && normCompany(v.company)) keys.push(`ats:${normCompany(v.company)}:${String(v.ats_requisition_id).trim().toLowerCase()}`);
  return [...new Set(keys)];
}

const srcKeys = keys => keys.filter(k => k.startsWith('src:'));
const sourceOfKey = k => k.split(':')[1];

// ---------- fuzzy similarity (candidates only, never merges) ----------

const comparableSalary = (a, b) => a?.min > 0 && b?.min > 0 && a.currency && a.currency === b.currency && a.period === b.period;

const features = v => ({ company: normCompany(v.company), title: normText(v.title), location: normText(v.location),
  published: v.published_at && Date.parse(v.published_at) });

export function similarity(a, b, left = features(a), right = features(b)) {
  const signals = [], contradictions = [];
  const ca = left.company, cb = right.company;
  if (!ca || ca !== cb) return { score: 0, signals: ['different-company'], contradictions };
  const ta = left.title, tb = right.title;
  const sim = ta && tb && ta !== tb ? overlap(left.titleSet ??= trigrams(ta), right.titleSet ??= trigrams(tb)) : 0;
  if (ta && ta === tb) signals.push('same-company-title');
  else if (sim >= 0.85) signals.push('same-company+title-sim:' + sim.toFixed(2));
  else return { score: 0, signals: ['different-title'], contradictions };
  let score = ta === tb ? 60 : 50;

  if (a.location && b.location) {
    if (left.location === right.location) { signals.push('location-match'); score += 10; }
    else contradictions.push('different-location');
  }
  if (a.published_at && b.published_at) {
    const diff = Math.abs(left.published - right.published) / 86400000;
    if (diff <= 7) { signals.push('date-within-7d'); score += 5; } else if (diff > 30) contradictions.push('dates-30d-apart');
  }
  if (comparableSalary(a.salary, b.salary)) {
    const ratio = Math.abs(a.salary.min - b.salary.min) / Math.max(a.salary.min, b.salary.min);
    if (ratio <= 0.1) { signals.push('salary-match'); score += 5; } else contradictions.push('different-salary');
  }
  if (a.source_id === b.source_id && a.source_vacancy_id !== b.source_vacancy_id) {
    const da = left.bodySet ??= trigrams(normText(a.description));
    const db = right.bodySet ??= trigrams(normText(b.description));
    if (overlap(da, db) < 0.9) contradictions.push('same-source-different-id');
  }
  return { score, signals, contradictions };
}

// ---------- reposts (Telegram / Threads) ----------

// Text similarity flags a potential repost. It cannot establish identity.
// Measured on real runs: reposts 0.85–0.99, digests and template posts of different vacancies ≤ 0.83.
const REPOST_TEXT_SIM = 0.85;
const REPOST_MAX_DAYS = 7;
const JOB_LINKS = [
  ['linkedin', /linkedin\.com\/jobs\/view\/(\d+)/gi],
  ['hirehi', /hirehi\.ru\/[^\s)\]]*?-(\d+)(?!\d)/gi],
  ['hh', /(?:hh\.(?:ru|kz|uz|ge|am)|rabota\.by)\/vacancy\/(\d+)/gi],
];

export const cleanPostText = s => normText(String(s || '').replace(/https?:\/\/\S+/g, ' ').replace(/\[[^\]]*\]/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, ' '));
const jobLinks = v => new Set(JOB_LINKS.flatMap(([site, re]) => [...String(v.description || '').matchAll(re)].map(m => `${site}:${m[1]}`)));

export function isRepost(a, b, left = features(a), right = features(b)) {
  if (!POST_KINDS.has(a.source_kind) || !POST_KINDS.has(b.source_kind)) return false;
  if (!left.title || left.title !== right.title || !a.published_at || !b.published_at) return false;
  if (Math.abs(left.published - right.published) > REPOST_MAX_DAYS * 864e5) return false;
  const ca = left.company, cb = right.company;
  if (ca && cb && ca !== cb) return false;
  const la = left.links ??= jobLinks(a), lb = right.links ??= jobLinks(b);
  if (la.size && lb.size && ![...la].some(k => lb.has(k))) return false;
  const da = left.postSet ??= trigrams(cleanPostText(a.description));
  const db = right.postSet ??= trigrams(cleanPostText(b.description));
  return overlap(da, db) >= REPOST_TEXT_SIM;
}

// ---------- representative choice (order-independent) ----------

const KIND_RANK = { platform: 0, telegram: 1, threads: 1 };
const repRank = v => [v.is_repost || v.is_aggregator || v.origin ? 1 : 0, KIND_RANK[v.source_kind] ?? 2, -(v.description || '').length, v.id];
const cmpRank = (a, b) => { const ra = repRank(a), rb = repRank(b); for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] < rb[i] ? -1 : 1; return 0; };

const CONFLICT_FIELDS = ['title', 'company', 'location', 'work_format', 'published_at'];
function conflictsOf(members) {
  const out = [];
  for (const f of CONFLICT_FIELDS) {
    const vals = members.filter(m => m[f] != null && m[f] !== '').map(m => ({ id: m.id, value: m[f] }));
    if (new Set(vals.map(v => (f === 'company' ? normCompany(v.value) : String(v.value)))).size > 1) out.push({ field: f, values: vals });
  }
  const salaries = members.filter(m => m.salary).map(m => ({ id: m.id, value: m.salary }));
  if (new Set(salaries.map(s => JSON.stringify(s.value))).size > 1) out.push({ field: 'salary', values: salaries });
  return out;
}

// ---------- history ----------

const STATE_RANK = { seen: 1, reviewed: 2, dismissed: 3, applied: 4 };

// Accepts current entries {source_id, source_vacancy_id, url?, company?, title?, state?}
// and legacy ones {id, platform?, url?, company?, title?}.
export function normalizeHistoryEntry(h) {
  let source_id = h.source_id || (h.platform ? sourceIdOf(h.platform) : null);
  let svid = h.source_vacancy_id != null ? String(h.source_vacancy_id) : null;
  if (!svid && h.id != null) {
    const m = /^([a-z0-9.-]{1,16})_(.+)$/i.exec(String(h.id));
    if (m && (!source_id || sourceIdOf(m[1]) === source_id)) { source_id = source_id || sourceIdOf(m[1]); svid = m[2]; }
    else svid = String(h.id);
  }
  const entry = { source_id, source_vacancy_id: svid, url: h.url || null, company: h.company || null, title: h.title || null, state: h.state || 'seen', at: h.at || null };
  const keys = [...(h.identity_keys || [])];
  if (source_id && svid) keys.push(`src:${source_id}:${svid}`);
  const page = pageKey(normUrl(entry.url));
  if (page) keys.push(page);
  return { ...entry, keys };
}

// Builds history from the profile snapshot: `history[]` plus legacy `applied_ids`, `{platform}_applied_ids`, `manual_reviewed`.
export function historyFromProfile(profile = {}) {
  const out = [...(profile.history || [])];
  for (const id of profile.applied_ids || []) out.push({ id: String(id), platform: 'hh', state: 'applied' });
  for (const [k, list] of Object.entries(profile)) {
    if (k.endsWith('_applied_ids') && k !== 'applied_ids') for (const id of list || []) out.push({ id: String(id), platform: k.replace(/_applied_ids$/, ''), state: 'applied' });
  }
  for (const item of profile.manual_reviewed || []) out.push(typeof item === 'object' ? { ...item, state: item.state || 'dismissed' } : { id: String(item), state: 'dismissed' });
  return out;
}

// ---------- main ----------

class UnionFind {
  constructor() { this.parent = new Map(); }
  find(x) { if (!this.parent.has(x)) this.parent.set(x, x); let r = x; while (this.parent.get(r) !== r) r = this.parent.get(r); this.parent.set(x, r); return r; }
  union(a, b) { const ra = this.find(a), rb = this.find(b); if (ra !== rb) this.parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); }
}

function groupBy(items, key) {
  const groups = new Map();
  for (const item of items) {
    const k = key(item);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(item);
  }
  return groups;
}

// vacancies: normalized vacancies (scripts/normalize.js). history: raw history entries (see historyFromProfile).
// links: user feedback { same: [[keyA, keyB]], different: [[keyA, keyB]] } — confirmed merge / merge prohibition.
// Returns one opportunity per proven identity. No record is ever dropped: every input is in some opportunity's snapshots.
export function dedupVacancies(vacancies, history = [], links = { same: [], different: [] }, { exactOnly = false, seenKeys } = {}) {
  // The same record fetched twice (pagination overlap) collapses; differing copies stay as extra snapshots.
  const copies = new Map();
  for (const v of vacancies) {
    if (!copies.has(v.id)) copies.set(v.id, new Map());
    copies.get(v.id).set(JSON.stringify(v), v);
  }
  const extraSnapshots = new Map();
  const records = [...copies.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, variants]) => {
    const list = [...variants.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v).sort(cmpRank);
    if (list.length > 1) extraSnapshots.set(id, list.slice(1));
    return list[0];
  });

  const uf = new UnionFind();
  const origins = new Set(vacancies.filter(v => v.origin?.page_status === 'ok' && v.origin.url).map(v => normUrl(v.origin.url)));
  const keysOf = new Map(records.map(r => {
    const keys = new Set([r, ...(extraSnapshots.get(r.id) || [])].flatMap(identityKeys));
    const url = normUrl(r.url);
    if (origins.has(url) && !pageKey(url)) keys.add('url:' + url);
    return [r.id, [...keys]];
  }));
  // Platform vacancy ids per group: two different ids of one platform are two vacancies.
  // Telegram / Threads post ids are excluded: several posts may repost one vacancy.
  const platformIds = keys => new Set(srcKeys(keys).filter(k => !['telegram', 'threads'].includes(sourceOfKey(k))));
  const groupIds = new Map(records.map(r => [r.id, platformIds(keysOf.get(r.id))]));
  const groupKeys = new Map(records.map(r => [r.id, new Set(keysOf.get(r.id))]));
  const blocked = [];
  const separated = (ka, kb) => links.different.some(([x, y]) => (ka.has(x) && kb.has(y)) || (ka.has(y) && kb.has(x)));
  const join = (a, b, key) => {
    const ra = uf.find(a), rb = uf.find(b);
    if (ra === rb) return true;
    const sa = groupIds.get(ra), sb = groupIds.get(rb);
    const clash = [...sa].some(x => [...sb].some(y => x !== y && sourceOfKey(x) === sourceOfKey(y)));
    if (clash || separated(groupKeys.get(ra), groupKeys.get(rb))) { blocked.push({ key, a, b, reason: clash ? 'platform-id-clash' : 'user-different' }); return false; }
    const ka = groupKeys.get(ra), kb = groupKeys.get(rb);
    uf.union(ra, rb);
    groupIds.set(uf.find(ra), new Set([...sa, ...sb]));
    groupKeys.set(uf.find(ra), new Set([...ka, ...kb]));
    return true;
  };

  // Edges processed in key order: the result does not depend on input order.
  const owners = new Map();
  for (const r of records) for (const k of keysOf.get(r.id)) { if (!owners.has(k)) owners.set(k, []); owners.get(k).push(r.id); }
  for (const k of [...owners.keys()].sort()) {
    const ids = owners.get(k);
    for (let i = 1; i < ids.length; i++) join(ids[0], ids[i], k);
  }
  const userLinked = new Set();
  for (const [x, y] of links.same) {
    const a = owners.get(x)?.[0], b = owners.get(y)?.[0];
    if (a && b && join(a, b, `user:${x}|${y}`)) { userLinked.add(a); userLinked.add(b); }
  }

  const groups = new Map();
  for (const r of records) { const root = uf.find(r.id); if (!groups.has(root)) groups.set(root, []); groups.get(root).push(r); }

  const hist = history.map(normalizeHistoryEntry);
  const byKey = new Map();
  for (const h of hist) for (const k of h.keys) {
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(h);
  }
  const opportunities = [...groups.values()].map(members => {
    const sorted = [...members].sort(cmpRank);
    const rep = sorted[0];
    const keys = [...new Set(members.flatMap(m => keysOf.get(m.id)))].sort();
    const snapshots = sorted.flatMap(m => [m, ...(extraSnapshots.get(m.id) || [])].map((v, i) =>
      i ? { ...v, snapshot_id: v.id + '#' + (i + 1) } : v));
    const pubs = snapshots.map(m => m.published_at).filter(Boolean).sort();
    const reposts = snapshots.map(m => m.source_posted_at).filter(Boolean).sort();
    const matched = [...new Set(keys.flatMap(k => byKey.get(k) || []))];
    const previous = seenKeys ? keys.filter(k => seenKeys.has(k)) : [];
    const user_state = matched.reduce((s, h) => ((STATE_RANK[h.state] || 0) > (STATE_RANK[s] || 0) ? h.state : s), previous.length ? 'seen' : null);
    return {
      ...rep,
      opportunity_id: keys.find(k => k.startsWith('src:')) || keys[0],
      identity_keys: keys,
      member_ids: sorted.map(m => m.id),
      seen_in: sorted.map(m => ({ source_id: m.source_id, id: m.id, url: m.url, post_url: m.post_url, tg_message_link: m.tg_message_link, published_at: m.published_at, source_posted_at: m.source_posted_at })),
      snapshots,
      published_at_earliest: pubs[0] || null,
      source_posted_at_latest: reposts.at(-1) || null,
      conflicts: conflictsOf(snapshots),
      dedup_confidence: members.length > 1 ? (members.some(m => userLinked.has(m.id)) ? 'user_confirmed' : 'confirmed') : null,
      possible_duplicates: [],
      seen_before: matched.length > 0 || previous.length > 0,
      seen_before_keys: [...new Set([...previous, ...matched.flatMap(h => h.keys.filter(k => keys.includes(k)))])],
      user_state,
      history_possible_matches: [],
    };
  }).sort((a, b) => (a.opportunity_id < b.opportunity_id ? -1 : 1));

  // A 'different' verdict can split two groups that share a derived identity.
  const ids = groupBy(opportunities, o => o.opportunity_id);
  for (const set of ids.values()) if (set.length > 1) {
    for (const o of set) o.opportunity_id = 'src:' + o.source_id + ':' + o.source_vacancy_id;
  }
  let possiblePairs = 0, userSeparated = 0;
  if (!exactOnly) {
    const cache = new Map();
    const cached = item => {
      if (!cache.has(item)) cache.set(item, features(item));
      return cache.get(item);
    };
    const groupedHistory = groupBy(hist, h => cached(h).company);
    const companyGroups = groupBy(opportunities, o => cached(o).company);
    const posts = opportunities.filter(o => POST_KINDS.has(o.source_kind) && o.published_at);
    const postGroups = groupBy(posts, o => cached(o).title);
    const flagged = new Set();
    const compare = (a, b, repost) => {
      const key = POST_KINDS.has(a.source_kind) && POST_KINDS.has(b.source_kind) && JSON.stringify([a.opportunity_id, b.opportunity_id].sort());
      if (key && flagged.has(key)) return;
      if (links.different.length && separated(new Set(a.identity_keys), new Set(b.identity_keys))) {
        if (key) flagged.add(key);
        userSeparated++; return;
      }
      const left = cached(a), right = cached(b);
      const s = repost ? null : similarity(a, b, left, right);
      if (repost ? !isRepost(a, b, left, right) : s.score < 50 || s.contradictions.length) return;
      if (key) flagged.add(key);
      possiblePairs++;
      const signals = repost ? ['similar-post-text'] : s.signals;
      a.possible_duplicates.push({ opportunity_id: b.opportunity_id, signals });
      b.possible_duplicates.push({ opportunity_id: a.opportunity_id, signals });
    };
    for (const [company, group] of companyGroups) {
      for (let i = 0; i < group.length; i++) {
        const a = group[i];
        for (let j = i + 1; j < group.length; j++) compare(a, group[j], false);
        if (a.seen_before) continue;
        for (const h of groupedHistory.get(company) || []) {
          if (!h.title) continue;
          const s = similarity(a, h, cached(a), cached(h));
          if (s.score >= 50 && !s.contradictions.length) a.history_possible_matches.push({ keys: h.keys, state: h.state, signals: s.signals });
        }
      }
    }
    for (const group of postGroups.values()) {
      group.sort((a, b) => cached(a).published - cached(b).published);
      for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
        if (cached(group[j]).published - cached(group[i]).published > REPOST_MAX_DAYS * 864e5) break;
        compare(group[i], group[j], true);
      }
    }
  }

  return {
    opportunities,
    stats: {
      input_records: vacancies.length,
      unique_records: records.length,
      opportunities: opportunities.length,
      merged_records: records.length - opportunities.length,
      possible_duplicate_pairs: possiblePairs,
      user_separated_pairs: userSeparated,
      blocked_merges: blocked,
      seen_before: opportunities.filter(o => o.seen_before).length,
    },
  };
}
