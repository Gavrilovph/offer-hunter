import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadSchema, validate, ValidationError } from './validate.js';
import { readJson, writeJson, sha256 } from './storage.js';
import { setting, PLATFORMS } from './config.js';
import { sourceIdOf, sourceKindOf, pageUrl, hasContact } from './normalize.js';
import { docsOf, originGap } from './filter.js';
import { normUrl } from './dedup.js';
import { thresholdDays } from './freshness.js';

export const sourcesPath = dataDir => join(dataDir, 'sources.json');
const DAY = 864e5;

// Profile fields that define *what* is searched. Changing any of them triggers a full rescan.
const SEARCH_FIELDS = ['job_title', 'keywords', 'role_aliases', 'geo_preference', 'geo_exclusions', 'geo_inclusions', 'work_format', 'office_locations', 'experience_level', 'salary_floor', 'salary_currency', 'salary_period', 'show_no_salary', 'user_blockers_global', 'user_blockers_tech', 'role_exclusions', 'excluded_duties', 'employer_exclusions', 'semantic_rules', 'vacancy_languages'];
const platformId = p => sourceIdOf(typeof p === 'string' ? p : p.domains?.[0] || p.url || p.name);
export function searchFingerprint(profile, id = 'hh') {
  const platform = (profile.platforms || []).find(p => platformId(p) === id);
  const age = thresholdDays({ source_kind: sourceKindOf(id) }, profile);
  const first = setting(profile, id === 'threads' ? 'threads_first_run_days' : 'first_run_days');
  const overlap = setting(profile, id === 'threads' ? 'threads_overlap_days' : 'daily_overlap_days');
  return sha256(JSON.stringify([age, platform?.area_ids, first, overlap, id === 'telegram' && setting(profile, 'telegram_overlap_posts'),
    profile.experience_years, profile.work_permit_countries, profile.english_level, profile.salary_gross,
    ...SEARCH_FIELDS.map(f => profile[f] ?? null)]));
}
const unique = xs => [...new Set(xs.filter(Boolean))];
const channel = c => {
  const name = typeof c === 'string' ? c : c.link || c.name || '';
  const key = name.trim().replace(/^https:\/\/t\.me\/(?:s\/)?|^@/i, '').split(/[/?#]/)[0].toLowerCase();
  if (!/^[a-z0-9_]+$/.test(key)) throw new Error('invalid Telegram channel: ' + name);
  return key;
};

function check(data) {
  const schema = loadSchema('sources');
  const errors = validate(schema, data);
  for (const [id, s] of Object.entries(data.sources || {})) {
    errors.push(...validate(schema.$defs.source, s, schema, `$.sources.${id}`));
    for (const [k, q] of Object.entries(s.queries || {})) errors.push(...validate(schema.$defs.query, q, schema, `$.sources.${id}.queries.${k}`));
  }
  for (const [url, l] of Object.entries(data.links || {})) errors.push(...validate(schema.$defs.link, l, schema, `$.links[${url}]`));
  if (errors.length) throw new ValidationError('sources', errors);
  return data;
}

export const emptySources = () => ({ schema_version: 1, sources: {}, links: {} });
export const loadSources = dataDir => (existsSync(sourcesPath(dataDir)) ? check(readJson(sourcesPath(dataDir))) : emptySources());
export const saveSources = (dataDir, data) => writeJson(sourcesPath(dataDir), check(data));

const emptyEntry = () => ({ last_attempt_at: null, last_successful_scan_at: null, last_full_rescan_at: null, last_status: null, fingerprint: null, queries: {} });

// Sources of this run: Threads + the user's platforms + Telegram (if channels are set), minus exclusions.
export function plannedSources(profile) {
  const excluded = new Set((profile.platform_exclusions || []).map(sourceIdOf));
  const ids = ['threads', ...(profile.platforms || []).map(platformId)];
  if ((profile.telegram_channels || []).length) ids.push('telegram');
  return [...new Set(ids)].filter(id => !excluded.has(id));
}


// Scan window of one source: first run / full rescan / incremental with overlap.
export function scanWindow(entry, profile, now, sourceId) {
  const kind = sourceKindOf(sourceId);
  const maxAge = thresholdDays({ source_kind: kind }, profile);
  const firstDays = kind === 'threads' ? setting(profile, 'threads_first_run_days') : setting(profile, 'first_run_days');
  const overlapDays = kind === 'threads' ? setting(profile, 'threads_overlap_days') : setting(profile, 'daily_overlap_days');
  const ago = days => new Date(now - days * DAY).toISOString();
  if (!entry?.last_successful_scan_at) return { mode: 'first', since: ago(Math.min(firstDays, maxAge)), reason: 'no successful scan yet' };
  if (entry.fingerprint !== searchFingerprint(profile, sourceId)) return { mode: 'full_rescan', since: ago(maxAge), reason: 'search criteria changed' };
  const lastFull = entry.last_full_rescan_at ? new Date(entry.last_full_rescan_at) : null;
  if (!lastFull || now - lastFull >= setting(profile, 'full_rescan_interval_days') * DAY) return { mode: 'full_rescan', since: ago(maxAge), reason: `full rescan every ${setting(profile, 'full_rescan_interval_days')} days` };
  return { mode: 'incremental', since: new Date(new Date(entry.last_successful_scan_at) - overlapDays * DAY).toISOString(), reason: `since last successful scan minus ${overlapDays} days overlap` };
}

const CYRILLIC = /[а-яё]/i;
const LATIN_ONLY = new Set(PLATFORMS.filter(p => p.latin_queries).map(p => p.source_id));
// International sites index English text only: Russian terms would waste requests there.
const termsFor = (id, terms) => {
  const latin = LATIN_ONLY.has(id) ? terms.filter(t => !CYRILLIC.test(t)) : [];
  return latin.length ? latin : terms;
};

// plan.json for the run: what to scan per source and per query/channel, and where partial scans stopped.
export function scanPlan(profile, sources, now) {
  const terms = unique([profile.job_title, ...(profile.keywords || []), ...(profile.role_aliases || [])]);
  const plan = plannedSources(profile).map(id => {
    const entry = sources.sources[id];
    const w = scanWindow(entry, profile, now, id);
    const keys = id === 'telegram' ? (profile.telegram_channels || []).map(channel)
      : id === 'threads' ? [...(profile.threads_queries?.length ? profile.threads_queries : terms),
        ...(profile.threads_accounts || []).map(a => '@' + a.replace(/^@/, '').toLowerCase())] : termsFor(id, terms);
    const queries = unique(keys).map(key => {
      const q = Object.hasOwn(entry?.queries || {}, key) ? entry.queries[key] : null;
      const fp = searchFingerprint(profile, id);
      const window = q ? scanWindow({ ...entry, ...q, fingerprint: q.fingerprint ?? entry?.fingerprint }, profile, now, id)
        : scanWindow(null, profile, now, id);
      return { key, ...window,
        watermark: window.mode === 'incremental' ? q.watermark : null,
        cursor: q?.cursor_fingerprint === fp && q?.cursor_mode === window.mode ? q.cursor : null,
        ...(id === 'telegram' ? { overlap_posts: setting(profile, 'telegram_overlap_posts') } : {}) };
    });
    return { source_id: id, ...w, queries };
  });
  if (!setting(profile, 'discovery_enabled')) return plan;
  const last = [profile.last_full_discovery_date, sources.sources.discovery?.last_successful_scan_at]
    .filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  const next = last ? new Date(Date.parse(last) + setting(profile, 'discovery_interval_days') * DAY) : now;
  const due = profile.force_discovery === true || now >= next;
  const tasks = (profile.platform_exclusions || []).map(sourceIdOf).includes('telegram') ? ['platforms'] : ['channels', 'platforms'];
  plan.push({ source_id: 'discovery', mode: due ? 'discovery' : 'not_scheduled', since: null,
    next: next.toISOString(), queries: due ? tasks.map(key => ({ key })) : [] });
  return plan;
}

// Coverage comes from the plan, never from an agent's aggregate "checked" alone.
export function reconcileLedger(ledger, plan = [], observedSources) {
  const result = structuredClone(ledger);
  const index = (rows, field) => {
    const m = new Map();
    for (const row of rows) {
      const key = row[field];
      if (m.has(key) || !key.trim() || Object.hasOwn(Object.prototype, key)) throw new Error('invalid or duplicate ' + field + ': ' + key);
      m.set(key, row);
    }
    return m;
  };
  const rows = index(result.sources, 'source_id');
  for (const p of plan) {
    let s = rows.get(p.source_id);
    if (!s) {
      s = { source_id: p.source_id, name: p.source_id, status: 'not_checked', reason: 'Нет результата в реестре' };
      result.sources.push(s);
    }
    if (p.mode === 'not_scheduled' && !rows.has(p.source_id)) {
      Object.assign(s, { status: 'not_scheduled', reason: 'Следующая проверка ' + p.next.slice(0, 10) });
    }
    const provided = index(s.queries || [], 'key');
    for (const { key } of p.queries || []) {
      if (!provided.has(key)) (s.queries ||= []).push({ key, status: 'not_checked', reason: 'Нет результата в реестре' });
    }
  }
  for (const s of result.sources) {
    index(s.queries || [], 'key');
    // A positive count with no surviving card for this source cannot advance
    // its queries, even if the other platforms produced a nonempty run.
    if (observedSources && s.source_id !== 'discovery' && s.found > 0 && !observedSources.has(s.source_id)
        && ['checked', 'partial'].includes(s.status)) {
      s.status = 'partial';
      s.reason = 'В реестре указаны вакансии, но карточки источника отсутствуют';
      for (const q of s.queries || []) if (q.status === 'checked') {
        Object.assign(q, { status: 'not_checked', reason: s.reason });
      }
    }
    if (s.status === 'not_scheduled' && !plan.some(p => p.source_id === s.source_id && p.mode === 'not_scheduled')) {
      s.status = 'not_checked';
      s.reason = 'Обязательный источник не проверен';
    }
    const incomplete = (s.queries || []).filter(q => q.status !== 'checked');
    if (s.status === 'checked' && (incomplete.length || s.found == null || !s.pages)) {
      s.status = 'partial';
      s.reason = incomplete.length ? 'Не проверены: ' + incomplete.map(q => q.key).join(', ') : 'Не указаны страницы или число вакансий';
    }
    if (s.status !== 'checked' && !s.reason?.trim()) s.reason = 'Причина не указана в реестре';
    for (const q of incomplete) if (!q.reason?.trim()) q.reason = s.reason;
  }
  return result;
}

export const queryChecked = (source, query) => ['checked', 'partial'].includes(source?.status) &&
  !!source.pages && source.found != null && query?.status === 'checked';

function newest(previous, incoming) {
  if (incoming == null) return previous;
  if (previous == null) return incoming;
  if ([previous, incoming].every(v => /^\d+$/.test(v))) return BigInt(incoming) < BigInt(previous) ? previous : incoming;
  return Date.parse(incoming) < Date.parse(previous) ? previous : incoming;
}

export function applyLedger(sources, ledger, plan, profile, now) {
  const at = now.toISOString(), next = structuredClone(sources), changes = [];
  for (const s of reconcileLedger(ledger, plan).sources) {
    if (s.status === 'not_scheduled') continue;
    const fp = searchFingerprint(profile, s.source_id);
    const e = next.sources[s.source_id] ||= emptyEntry();
    const planned = plan.find(p => p.source_id === s.source_id);
    e.last_attempt_at = at;
    e.last_status = s.status;
    for (const q of s.queries || []) {
      const cur = e.queries[q.key] ||= { last_successful_scan_at: null, watermark: null, cursor: null };
      const mode = planned?.queries?.find(item => item.key === q.key)?.mode || planned?.mode || 'first';
      if (cur.cursor_fingerprint !== fp || cur.cursor_mode !== mode) cur.cursor = null;
      if (queryChecked(s, q)) {
        const watermark = mode === 'incremental' || cur.fingerprint === fp ? newest(cur.watermark, q.watermark) : q.watermark ?? null;
        Object.assign(cur, { last_successful_scan_at: at, watermark, cursor: null, fingerprint: fp });
        if (mode !== 'incremental') cur.last_full_rescan_at = at;
        delete cur.cursor_mode;
        delete cur.cursor_fingerprint;
      } else if (q.status === 'partial') {
        Object.assign(cur, { cursor: q.cursor ?? null, cursor_fingerprint: fp, cursor_mode: mode });
      }
    }
    if (s.status === 'checked') {
      e.last_successful_scan_at = at;
      if (planned?.mode !== 'incremental') { e.last_full_rescan_at = at; e.fingerprint = fp; }
      changes.push({ source_id: s.source_id, watermark: 'advanced', mode: planned?.mode ?? null });
    } else changes.push({ source_id: s.source_id, watermark: 'kept', reason: s.status });
  }
  return { sources: next, changes };
}

// Link-verification cache from normalized vacancies that the agent actually checked (verified_at set).
export function recordLinks(sources, vacancies) {
  const next = structuredClone(sources);
  for (const v of vacancies) {
    const url = pageUrl(v) && 'https://' + normUrl(pageUrl(v));
    if (!url || !v.verified_at || v.availability.page_status === 'unchecked') continue;
    const status = v.availability.closed_signal ? 'closed' : v.availability.page_status;
    const prev = next.links[url];
    if (!prev || prev.checked_at < v.verified_at) next.links[url] = { status, checked_at: v.verified_at };
  }
  return next;
}

export function cachedLink(sources, url, profile, now) {
  const l = url && (sources.links['https://' + normUrl(url)] || sources.links[url]);
  return l && now >= new Date(l.checked_at) && now - new Date(l.checked_at) < setting(profile, 'link_check_ttl_hours') * 3600e3 ? l : null;
}

// A cache hit carries its verdict. It never supplies missing text or an origin.
export function useCachedLinks(vacancies, sources, profile, now) {
  for (const v of vacancies) {
    if (v.availability.page_status !== 'unchecked' || v.availability.closed_signal) continue;
    const hit = cachedLink(sources, pageUrl(v), profile, now);
    if (!hit) continue;
    if (hit.status === 'closed') v.availability.closed_signal = true;
    else v.availability.page_status = hit.status;
    v.verified_at = hit.checked_at;
    v.link_cache_hit = true;
  }
  return vacancies;
}

// Round-robin enrichment queue: batches of `batch_size` per source, one batch per source per round,
// so one big source cannot starve the others. Only non-blocked opportunities need work.
export function enrichmentQueue(filtered, sources, profile, now) {
  const size = setting(profile, 'batch_size');
  const groups = new Map(), queued = new Map();
  const candidates = filtered.results.flatMap(o => {
    if (o.evaluation.decision === 'block') return [];
    if (!o.snapshots?.some(pageUrl)) return [o];
    return o.snapshots.map(s => ({ ...s, snapshots: [s], opportunity_id: o.opportunity_id, evaluation: o.evaluation }));
  });
  for (const r of candidates) {
    const url = pageUrl(r);
    if (!url) continue;
    const needsDescription = !docsOf(r, profile).some(d => d.description?.trim());
    const cached = cachedLink(sources, url, profile, now);
    const needsLinkCheck = r.availability.page_status === 'unchecked' && !cached;
    const gap = originGap(r, profile);
    const needsOrigin = gap === 'origin-unchecked' || (gap === 'origin-not-found' && (r.snapshots || [r]).every(s => !s.origin));
    if (r.enrichment_attempted && !(needsOrigin && r.availability.page_status === 'ok')) continue;
    if (cached?.status === 'closed' && r.availability.page_status === 'unchecked') continue;
    if (gap === 'origin-not-found' && !needsOrigin) continue;
    const needsRoute = Object.hasOwn(r, 'response_route') && r.response_route !== 'page' &&
      !(r.response_route === 'contact' && hasContact(r));
    if (!needsOrigin && !needsDescription && !needsLinkCheck && !needsRoute) continue;
    const needs = needsOrigin ? 'origin' : needsDescription ? 'description' : needsLinkCheck ? 'link_check' : 'route';
    const key = normUrl(url);
    if (queued.has(key)) {
      const prev = queued.get(key);
      const priority = ['origin', 'description', 'link_check', 'route'];
      if (priority.indexOf(needs) < priority.indexOf(prev.needs)) prev.needs = needs;
      continue;
    }
    const item = { opportunity_id: r.opportunity_id, url, needs, decision: r.evaluation.decision, cached_link: cached };
    queued.set(key, item);
    if (!groups.has(r.source_id)) groups.set(r.source_id, []);
    groups.get(r.source_id).push(item);
  }
  const order = { pass: 0, needs_review: 1 };
  const batches = [...groups.keys()].sort().map(id => {
    const items = groups.get(id).sort((a, b) => order[a.decision] - order[b.decision] || a.opportunity_id.localeCompare(b.opportunity_id));
    return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => ({ source_id: id, items: items.slice(i * size, (i + 1) * size) }));
  });
  const rounds = [];
  for (let i = 0; batches.some(b => b[i]); i++) rounds.push({ round: i + 1, batches: batches.map(b => b[i]).filter(Boolean) });
  return { batch_size: size, total: [...groups.values()].reduce((n, g) => n + g.length, 0), rounds };
}
