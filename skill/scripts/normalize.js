import { assertValid, validate, loadSchema } from './validate.js';

import { PLATFORMS } from './config.js';

const ALIAS_INDEX = new Map(PLATFORMS.flatMap(p =>
  [p.source_id, p.name, ...p.domains, ...(p.aliases || [])].map(a => [a.toLowerCase(), p.source_id])));

export function safeUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\s\x00-\x1f<>\\]/.test(value)) return null;
  try {
    const u = new URL(value);
    return !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

export function pageUrl(r) {
  const url = safeUrl(r.url) || safeUrl(r.post_url);
  if (url) return url;
  const post = parseTelegramLink(r.tg_message_link);
  return post ? 'https://t.me/' + post.channel + '/' + post.message_id : safeUrl(r.tg_message_link);
}
export const verifiedContact = c => typeof c?.type === 'string' && c.type.trim() &&
  typeof c.value === 'string' && c.value.trim() && !!safeUrl(c.source_url);
export const hasContact = r => r.contacts?.some(verifiedContact);

export function sourceIdOf(platform) {
  const p = String(platform || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  return ALIAS_INDEX.get(p) || p.replace(/\.(ru|com|me|io|net|org|by|kz)$/, '').replace(/[^a-z0-9]+/g, '-') || 'unknown';
}

export const sourceKindOf = sourceId => (sourceId === 'telegram' ? 'telegram' : sourceId === 'threads' ? 'threads' : 'platform');

const TG_POST = /^https:\/\/(?:www\.)?t\.me\/(?:s\/)?([A-Za-z0-9_]{3,})\/(\d+)\/?(?:[?#].*)?$/i;
const THREADS_POST = /^https:\/\/(?:www\.)?threads\.(?:com|net)\/@([^/]+)\/post\/([A-Za-z0-9_-]+)/;
const HH_VACANCY = /\/vacancy\/(\d+)/;

// LinkedIn shows one vacancy under many links: /jobs/view/<id>, /jobs/view/<title>-<id> and lists with ?currentJobId=<id>.
export function linkedinJobId(link) {
  const url = safeUrl(link) && new URL(link);
  if (!url || !/(?:^|\.)linkedin\.com$/i.test(url.hostname)) return null;
  const id = /^\/jobs\/view\/(?:[^/]*-)?(\d{6,})\/?$/.exec(url.pathname)?.[1] ?? (url.pathname.startsWith('/jobs/') ? url.searchParams.get('currentJobId') : null);
  return /^\d{6,}$/.test(id ?? '') ? id : null;
}

export function parseTelegramLink(link) {
  const m = TG_POST.exec(link || '');
  return m ? { channel: m[1].toLowerCase(), message_id: m[2] } : null;
}

function deriveSourceVacancyId(raw, sourceId) {
  if (sourceId === 'telegram') {
    const tg = parseTelegramLink(raw.tg_message_link) || parseTelegramLink(raw.url);
    return tg ? `${tg.channel}/${tg.message_id}` : null;
  }
  if (sourceId === 'threads') {
    const m = THREADS_POST.exec(raw.post_url || raw.url || '');
    return m ? m[2] : null;
  }
  if (raw.source_vacancy_id != null && String(raw.source_vacancy_id).trim()) return String(raw.source_vacancy_id).trim();
  if (sourceId === 'hh') {
    const m = HH_VACANCY.exec(raw.url || '');
    if (m) return m[1];
  }
  if (sourceId === 'linkedin' && linkedinJobId(raw.url)) return linkedinJobId(raw.url);
  if (raw.id != null) {
    const id = String(raw.id).trim();
    const prefixed = /^([a-z0-9.-]{1,16})_(.+)$/i.exec(id);
    if (prefixed && (sourceIdOf(prefixed[1]) === sourceId || prefixed[1].toLowerCase() === String(raw.platform).toLowerCase())) return prefixed[2];
    if (id) return id;
  }
  return null;
}

// Returns ISO string, or null for absent values. Unparseable values are reported in issues.
function toIso(value, field, issues) {
  if (value === undefined || value === null || value === '') return null;
  const ms = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
  if (!Number.isFinite(new Date(ms).getTime())) { issues.push({ field, value: String(value), issue: 'unparseable' }); return null; }
  return new Date(ms).toISOString();
}

const CURRENCY = { RUR: 'RUB', '₽': 'RUB', 'РУБ': 'RUB', 'РУБ.': 'RUB', $: 'USD', '€': 'EUR', '₸': 'KZT', BYR: 'BYN' };
export const normCurrency = c => {
  if (!c) return null;
  const u = String(c).trim().toUpperCase();
  return CURRENCY[u] || (/^[A-Z]{3}$/.test(u) ? u : null);
};

const PERIOD = { month: 'month', monthly: 'month', mon: 'month', 'месяц': 'month', year: 'year', annual: 'year', yearly: 'year', 'год': 'year', day: 'day', shift: 'day', hour: 'hour', hourly: 'hour', 'час': 'hour', project: 'project' };
const normPeriod = p => (p ? PERIOD[String(p).trim().toLowerCase()] || null : null);

function normWorkFormat(f) {
  const s = String(f || '').toLowerCase();
  if (/remote|удал[её]н/.test(s) && /office|офис|on-?site|hybrid|гибрид/.test(s)) return 'unknown';
  if (/remote|удал[её]н/.test(s)) return 'remote';
  if (/hybrid|гибрид/.test(s)) return 'hybrid';
  if (/office|офис|on-?site/.test(s)) return 'office';
  return 'unknown';
}

function pageStatusOf(raw) {
  if (raw.page_status) return raw.page_status;
  if (raw.page_available === false) return 'error';
  if (raw.page_available === true) return 'ok';
  return 'unchecked';
}

// Listing cards carry the grade as a separate token («; senior;» on HireHi, «| SENIOR |» on Talnexa) while the title omits it.
const SNIPPET_LEVELS = { intern: 'intern', junior: 'junior', middle: 'mid', senior: 'senior', lead: 'lead' };
function seniorityFromSnippet(snippet) {
  for (const token of String(snippet || '').split(/[;|]/)) {
    const level = SNIPPET_LEVELS[token.trim().toLowerCase().replace(/\+$/, '')];
    if (level) return level;
  }
  return null;
}

function normOrigin(origin, issues) {
  if (!origin) return null;
  return {
    url: safeUrl(origin.url),
    chain: origin.chain || [],
    page_status: origin.page_status || 'unchecked',
    closed_signal: origin.closed === true ? true : null,
    evidence: origin.evidence ?? null,
    verified_at: toIso(origin.verified_at, 'origin.verified_at', issues),
  };
}

export class NormalizationError extends Error {
  constructor(index, message) {
    super(`raw[${index}]: ${message}`);
    this.name = 'NormalizationError';
    this.index = index;
  }
}

export function normalizeVacancy(raw, { now = new Date(), index = 0 } = {}) {
  const rawErrors = validate(loadSchema('raw-vacancy'), raw);
  if (rawErrors.length) throw new NormalizationError(index, rawErrors.map(e => `${e.path} ${e.message}`).join('; '));

  const source_id = sourceIdOf(raw.platform);
  const source_kind = sourceKindOf(source_id);
  if (source_kind === 'telegram' && !parseTelegramLink(raw.tg_message_link) && !parseTelegramLink(raw.url)) throw new NormalizationError(index, 'Telegram vacancy without a direct t.me/<channel>/<id> link');
  const source_vacancy_id = deriveSourceVacancyId(raw, source_id);
  if (!source_vacancy_id) throw new NormalizationError(index, `no stable identity for platform "${raw.platform}" (need source_vacancy_id, id, or a post/vacancy link)`);

  const date_issues = [];
  const is_repost = raw.is_repost === true;
  const posted = toIso(raw.posted_date, 'posted_date', date_issues);
  // posted_date is the vacancy publication date, except for reposts where it is only the repost date.
  const published_at = toIso(raw.published_at, 'published_at', date_issues) ?? (is_repost ? null : posted);
  const source_posted_at = toIso(raw.source_posted_at, 'source_posted_at', date_issues) ?? (is_repost ? posted : null);

  const hasSalary = raw.salary_min != null || raw.salary_max != null;
  const description = raw.full_description?.trim() || null;
  const tg = parseTelegramLink(raw.tg_message_link) || parseTelegramLink(raw.url);
  for (const url of [raw.url, raw.post_url, raw.tg_message_link, raw.origin?.url, ...(raw.origin?.chain || [])]) {
    if (url && !safeUrl(url)) throw new NormalizationError(index, 'invalid HTTPS link');
  }

  const vacancy = {
    schema_version: 1,
    id: `${source_id}_${source_vacancy_id}`,
    source_id,
    source_domain: raw.platform ? String(raw.platform).toLowerCase() : null,
    source_vacancy_id,
    source_kind,
    platform: String(raw.platform),
    title: (raw.title || '').replace(/\s+/g, ' ').trim(),
    company: raw.company ? String(raw.company).trim() : null,
    url: safeUrl(raw.url),
    post_url: safeUrl(raw.post_url),
    tg_message_link: tg ? 'https://t.me/' + tg.channel + '/' + tg.message_id : null,
    response_route: raw.response_route || null,
    source_channel: raw.source_channel || tg?.channel || null,
    is_repost,
    location: raw.location || null,
    countries: raw.countries || [],
    work_format: normWorkFormat(raw.work_format),
    salary: hasSalary ? {
      min: raw.salary_min ?? null,
      max: raw.salary_max ?? null,
      currency: normCurrency(raw.salary_currency),
      period: normPeriod(raw.salary_period),
      gross: raw.salary_gross ?? null,
    } : null,
    description,
    enrichment_attempted: raw.enrichment_attempted === true,
    description_from_origin: raw.description_from_origin === true,
    description_snippet: raw.description_snippet ?? (description ? description.slice(0, 400) : null),
    published_at,
    source_posted_at,
    updated_at: toIso(raw.updated_at, 'updated_at', date_issues),
    discovered_at: toIso(raw.discovered_at, 'discovered_at', date_issues) ?? now.toISOString(),
    verified_at: toIso(raw.verified_at, 'verified_at', date_issues),
    date_issues,
    availability: {
      closed_signal: raw.closed === true || raw.status === 'closed' ? true : null,
      page_status: pageStatusOf(raw),
    },
    contacts: raw.contacts || [],
    ats_requisition_id: raw.ats_requisition_id || null,
    canonical_url_verified: raw.canonical_url_verified === true,
    is_aggregator: raw.is_aggregator === true,
    origin: normOrigin(raw.origin, date_issues),
    requirements: {
      employment_type: raw.employment?.id || raw.employment_type || null,
      experience_years_min: raw.experience_years_required ?? null,
      english_level: raw.english_level_required ?? null,
      work_permit_countries: raw.work_permit_countries_required ?? null,
      seniority: raw.seniority ?? seniorityFromSnippet(raw.description_snippet),
    },
    raw: raw.raw ?? null,
  };
  return assertValid('vacancy', vacancy);
}

// Normalizes the whole batch; invalid records are returned in `rejected`, never silently dropped.
export function normalizeBatch(rawList, { now = new Date() } = {}) {
  const vacancies = [], rejected = [];
  rawList.forEach((raw, index) => {
    try { vacancies.push(normalizeVacancy(raw, { now, index })); }
    catch (e) { rejected.push({ index, error: e.message, raw }); }
  });
  return { vacancies, rejected };
}
