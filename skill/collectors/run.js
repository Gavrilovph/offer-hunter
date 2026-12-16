#!/usr/bin/env node
// One command from the saved profile to vacancies ready for assessment. Reads public pages only and sends nothing.
// node collectors/run.js <data_dir> search [--new]   collect from every planned source, or continue an interrupted run
// node collectors/run.js <data_dir> paste            vacancies the user pasted, a JSON array on stdin
// node collectors/run.js <data_dir> linkedin-links [--new]   search pages for Claude to open in the browser
// node collectors/run.js <data_dir> linkedin         the cards from those pages on stdin; prints which vacancies to open
// node collectors/run.js <data_dir> linkedin-pages   the opened vacancies on stdin
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORMS } from '../scripts/config.js';
import { linkedinJobId, pageUrl, parseTelegramLink, safeUrl, sourceIdOf } from '../scripts/normalize.js';
import { FILES, runPipeline } from '../scripts/pipeline.js';
import { loadSources } from '../scripts/sources.js';
import { createRun, localDate, recover } from '../scripts/state.js';
import { readJson, writeJson } from '../scripts/storage.js';
import { loadSearch, writeSnapshot } from '../scripts/user-profile.js';
import { mentionsAny } from './common.js';
import * as habr from './habr.js';
import * as hh from './hh.js';
import * as himalayas from './himalayas.js';
import * as linkedin from './linkedin.js';
import { createClient, PageError, RULES } from './http.js';
import * as telegram from './telegram.js';

const COLLECTORS = { hh, habr, himalayas, telegram };
const COLLECT_PHASES = ['plan', 'collect', 'enrich', 'normalize', 'dedup'];
const DETAILS_BATCH = 5;
const DAY = 864e5;

const stopsPath = dataDir => join(dataDir, 'collectors.json');
const loadStops = dataDir => (existsSync(stopsPath(dataDir)) ? readJson(stopsPath(dataDir)).stops : {});
const saveStops = (dataDir, stops) => writeJson(stopsPath(dataDir), { schema_version: 1, stops });

const platformOf = id => PLATFORMS.find(p => p.source_id === id);
const ledgerRow = (id, fields) => ({ source_id: id, name: platformOf(id)?.name ?? id, ...(platformOf(id) ? { url: platformOf(id).url } : {}), ...fields });
const joinReasons = reasons => [...new Set(reasons.filter(Boolean))].join('; ') || null;

// ---------- run ----------

const isToday = (at, now, timeZone) => at != null && localDate(new Date(at), timeZone) === localDate(now, timeZone);

function openRun(dataDir, { now, fresh }) {
  const timeZone = loadSearch(dataDir).timezone || 'UTC';
  if (!fresh) {
    const last = recover(dataDir);
    if (last.run_id && last.next_phase && last.next_phase !== 'init') return { ...last, resumed: true };
    if (Object.values(loadSources(dataDir).sources).some(s => isToday(s.last_successful_scan_at, now, timeZone))) throw new Error('vacancies were already collected today; ask the user, then repeat with --new');
  }
  return { ...createRun(dataDir, { now, timeZone }), resumed: false };
}

function prepare(dataDir, dir, now) {
  if (!existsSync(join(dir, FILES.profile))) writeSnapshot(dataDir, dir, now);
  if (!existsSync(join(dir, FILES.plan))) runPipeline('plan', dir, { now });
  return { profile: readJson(join(dir, FILES.profile)), plan: readJson(join(dir, FILES.plan)).sources };
}

// ---------- search pages ----------

function rowOf(task, { vacancies, queries, pages, skipped, notes = [] }) {
  const checked = queries.filter(q => q.status === 'checked').length;
  return ledgerRow(task.source_id, {
    status: checked === queries.length ? 'checked' : vacancies.length || checked || queries.some(q => q.status === 'partial') ? 'partial' : 'unavailable',
    reason: joinReasons([...queries.map(q => q.reason), ...notes, skipped && `не подошли по заголовку: ${skipped}`]),
    found: vacancies.length, pages, queries,
  });
}

// A broken source is a ledger entry, never the end of the search.
async function searchSource(task, context) {
  const collector = COLLECTORS[task.source_id];
  if (!collector) return { vacancies: [], row: ledgerRow(task.source_id, { status: 'not_checked', reason: 'автоматического сбора для этой площадки пока нет' }) };
  try {
    const result = await collector.search(task, context);
    return { vacancies: result.vacancies, row: rowOf(task, result) };
  } catch (e) {
    return { vacancies: [], row: ledgerRow(task.source_id, { status: 'unavailable', reason: `сбой сборщика: ${e.message}` }) };
  }
}

// ---------- full texts ----------

const applyPages = (dir, pages, now) => {
  const input = join(dir, FILES.parts, 'tmp', 'pages.json');
  writeJson(input, pages);
  runPipeline('enrich-apply', dir, { now, input });
};
const queuedItems = dir => readJson(join(dir, FILES.enrichment)).rounds.flatMap(r => r.batches.flatMap(b => b.items));

// The main stack first, then new before old: the limit should cut the least promising pages.
function byPromise(items, raw, profile) {
  const records = new Map(raw.map(r => [pageUrl(r), r]));
  const weight = r => (mentionsAny(r?.title, profile.core_stack) ? 0 : mentionsAny(r?.title, profile.user_blockers_tech) ? 2 : 1);
  return items.map(i => ({ url: i.url, record: records.get(i.url) }))
    .sort((a, b) => weight(a.record) - weight(b.record) || Date.parse(b.record?.published_at ?? 0) - Date.parse(a.record?.published_at ?? 0))
    .map(i => i.url);
}

async function openPages(sourceId, urls, budget, context, apply) {
  const collector = COLLECTORS[sourceId], { client } = context;
  const opened = { ok: 0, failed: 0 };
  let batch = {};
  const flush = () => { if (Object.keys(batch).length) apply(batch); batch = {}; };
  for (const url of collector?.details ? urls.slice(0, budget) : []) {
    if (client.stopped) break;
    try {
      batch[url] = await collector.details(url, context);
      opened.ok++;
    } catch (e) {
      if (!(e instanceof PageError)) throw e;
      if (client.stopped) break;
      batch[url] = { page_status: 'error' };
      opened.failed++;
    }
    if (Object.keys(batch).length === DETAILS_BATCH) flush();
  }
  flush();
  return opened;
}

async function fetchDetails(dir, profile, contextOf, { now, rules }) {
  const apply = pages => applyPages(dir, pages, now);
  const queued = () => readJson(join(dir, FILES.enrichment)).rounds.flatMap(r => r.batches);
  runPipeline('enrich', dir, { now });
  const raw = readJson(join(dir, FILES.raw)), items = new Map();
  for (const b of queued()) items.set(b.source_id, [...(items.get(b.source_id) || []), ...b.items]);
  const opened = {};
  await Promise.all([...items].map(async ([id, list]) => {
    const before = raw.filter(r => sourceIdOf(r.platform) === id && r.enrichment_attempted && r.page_status !== 'unchecked').length;
    const budget = Math.max(0, rules.details_per_source - before);
    opened[id] = await openPages(id, byPromise(list, raw, profile), budget, contextOf(id), apply);
  }));
  // Pages beyond the limit stay visible in the report as unopened.
  const left = queued();
  if (left.length) apply(Object.fromEntries(left.flatMap(b => b.items.map(i => [i.url, { page_status: 'unchecked' }]))));
  return { opened, unopened: Object.fromEntries([...new Set(left.map(b => b.source_id))].map(id => [id, left.filter(b => b.source_id === id).reduce((n, b) => n + b.items.length, 0)])) };
}

// ---------- commands ----------

const summaryOf = (dataDir, run, ledger, extra = {}) => {
  const opportunities = readJson(join(run.run_dir, FILES.opportunities)).opportunities;
  return {
    run_id: run.run_id, run_dir: run.run_dir, resumed: run.resumed,
    sources: ledger.sources.map(({ source_id, status, found, reason }) => ({ source_id, status, found: found ?? null, reason: reason ?? null })),
    ...extra, opportunities: opportunities.length, to_assess: opportunities.filter(o => o.assessment_required).length,
    next_phase: recover(dataDir).next_phase,
  };
};

export async function search(dataDir, { now: fixedNow, fresh = false, rules = RULES, ...network } = {}) {
  const now = fixedNow ?? new Date();
  const run = openRun(dataDir, { now, fresh });
  const dir = run.run_dir, ledgerPath = join(dir, FILES.ledger);
  if (run.resumed && !COLLECT_PHASES.includes(run.next_phase)) return summaryOf(dataDir, run, readJson(ledgerPath));

  const { profile, plan } = prepare(dataDir, dir, now);
  const stops = loadStops(dataDir), clients = new Map();
  const slow = id => stops[id] && now - new Date(stops[id].at) < rules.slow_days_after_stop * DAY;
  const contextOf = id => {
    if (!clients.has(id)) clients.set(id, createClient(id, { ...network, rules, slow: !!slow(id) }));
    return { client: clients.get(id), profile, now, rules };
  };

  const ledger = existsSync(ledgerPath) ? readJson(ledgerPath) : { schema_version: 1, sources: [] };
  await Promise.all(plan.filter(task => !ledger.sources.some(s => s.source_id === task.source_id)).map(async task => {
    const { vacancies, row } = await searchSource(task, COLLECTORS[task.source_id] && contextOf(task.source_id));
    writeJson(join(dir, FILES.parts, task.source_id + '.json'), vacancies);
    ledger.sources.push(row);
    writeJson(ledgerPath, ledger);
  }));

  // An interrupted run keeps the pages it has already opened.
  if (['plan', 'collect'].includes(recover(dataDir).next_phase)) runPipeline('collect', dir, { now: fixedNow });
  const { opened, unopened } = await fetchDetails(dir, profile, contextOf, { now: fixedNow, rules });

  for (const row of ledger.sources) {
    const client = clients.get(row.source_id), missed = unopened[row.source_id];
    if (client) row.opened_pages = (row.opened_pages || 0) + client.requests;
    if (missed) row.reason = joinReasons([row.reason, `без полного текста: ${missed} (${client?.stopped || 'лимит за один поиск'})`]);
    if (client?.refused) stops[row.source_id] = { at: now.toISOString(), reason: client.stopped };
  }
  writeJson(ledgerPath, ledger);
  saveStops(dataDir, stops);
  runPipeline('normalize', dir, { now: fixedNow });
  runPipeline('dedup', dir, { now: fixedNow });
  return summaryOf(dataDir, run, ledger, { opened });
}

const PASTED_FIELDS = ['title', 'company', 'location', 'work_format', 'salary_min', 'salary_max', 'salary_currency', 'salary_period', 'salary_gross', 'published_at'];

function pastedRecord(v, index, now) {
  let url = safeUrl(v.url);
  if (!url || !v.title?.trim() || !v.text?.trim()) throw new Error(`vacancy ${index + 1}: url (https), title and text are required`);
  const platform = new URL(url).hostname.replace(/^www\./, '');
  if (/(?:^|\.)linkedin\.com$/.test(platform)) {
    const id = linkedinJobId(url);
    if (!id) throw new Error(`vacancy ${index + 1}: this LinkedIn link does not name a vacancy, open the vacancy itself`);
    url = `https://www.linkedin.com/jobs/view/${id}/`;
  }
  const { pathname } = new URL(url);
  return {
    ...Object.fromEntries(PASTED_FIELDS.filter(f => v[f] != null).map(f => [f, v[f]])),
    platform: linkedinJobId(url) ? 'linkedin.com' : platform, url, ...(parseTelegramLink(url) ? { tg_message_link: url } : sourceIdOf(platform) === 'hh' || linkedinJobId(url) ? {} : { source_vacancy_id: pathname.replace(/^\/+|\/+$/g, '') || 'home' }),
    full_description: v.text.trim(), page_status: 'ok', verified_at: now.toISOString(), enrichment_attempted: true, response_route: 'page',
  };
}

export function paste(dataDir, items, { now: fixedNow } = {}) {
  const now = fixedNow ?? new Date();
  if (!Array.isArray(items) || !items.length) throw new Error('expected a JSON array of vacancies');
  const records = items.map((v, i) => pastedRecord(v, i, now));
  const run = { ...createRun(dataDir, { now, timeZone: loadSearch(dataDir).timezone || 'UTC' }), resumed: false };
  const { plan } = prepare(dataDir, run.run_dir, now);
  const bySource = new Map();
  for (const r of records) bySource.set(sourceIdOf(r.platform), [...(bySource.get(sourceIdOf(r.platform)) || []), r]);
  const ledger = { schema_version: 1, sources: [
    ...[...bySource].map(([id, list]) => ledgerRow(id, { status: 'partial', found: list.length, reason: 'вакансию добавил пользователь, поиск не запускался' })),
    ...plan.filter(t => !bySource.has(t.source_id)).map(t => ledgerRow(t.source_id, { status: 'not_checked', reason: 'поиск не запускался' })),
  ] };
  writeJson(join(run.run_dir, FILES.parts, 'pasted.json'), records);
  writeJson(join(run.run_dir, FILES.ledger), ledger);
  for (const command of ['collect', 'enrich', 'normalize', 'dedup']) runPipeline(command, run.run_dir, { now: fixedNow });
  return summaryOf(dataDir, run, ledger);
}

// ---------- LinkedIn: Claude reads the pages, the code decides what to open and what to keep ----------

// One search a day: the pages are opened under the user's account.
export function linkedinLinks(dataDir, { now = new Date(), fresh = false, rules = RULES } = {}) {
  const search = loadSearch(dataDir);
  if (!fresh && isToday(loadSources(dataDir).sources.linkedin?.last_attempt_at, now, search.timezone || 'UTC')) throw new Error('LinkedIn was already searched today; ask the user, then repeat with --new');
  return linkedin.searchLinks(search, { pages: rules.linkedin.pages_per_search });
}

// pages: [{ region, cards: [{ id, lines }] }]. Starts a run of its own and returns the vacancies worth opening.
export function linkedinCards(dataDir, pages, { now: fixedNow, rules = RULES } = {}) {
  const now = fixedNow ?? new Date(), search = loadSearch(dataDir);
  const queries = [...(search.keywords || []), ...(search.core_stack || [])].map(key => ({ key }));
  const unique = linkedin.parseCards(pages, search, now);
  const skipped = {}, applied = [], records = [];
  for (const { applied: done, ...record } of unique) {
    const reason = linkedin.skipReason({ ...record, applied: done }, queries, search);
    if (done) applied.push({ url: record.url, title: record.title, company: record.company });
    if (reason) skipped[reason] = (skipped[reason] || 0) + 1;
    else records.push(record);
  }
  const run = { ...createRun(dataDir, { now, timeZone: search.timezone || 'UTC' }), resumed: false }, dir = run.run_dir;
  const { profile, plan } = prepare(dataDir, dir, now);
  const reason = joinReasons(['прочитаны только первые страницы поиска', ...Object.entries(skipped).map(([why, n]) => `${why}: ${n}`)]);
  const ledger = { schema_version: 1, sources: [
    ledgerRow('linkedin', { status: 'partial', found: records.length, reason }),
    ...plan.filter(t => t.source_id !== 'linkedin').map(t => ledgerRow(t.source_id, { status: 'not_checked', reason: 'искали только на LinkedIn' })),
  ] };
  writeJson(join(dir, FILES.parts, 'linkedin.json'), records);
  writeJson(join(dir, FILES.ledger), ledger);
  for (const command of ['collect', 'enrich']) runPipeline(command, dir, { now: fixedNow });
  const open = byPromise(queuedItems(dir), readJson(join(dir, FILES.raw)), profile).slice(0, rules.linkedin.details);
  return { run_id: run.run_id, run_dir: dir, cards: unique.length, skipped, applied, queued: queuedItems(dir).length,
    open: open.map(url => { const r = records.find(x => x.url === url); return { id: r.source_vacancy_id, url, title: r.title, company: r.company, location: r.location }; }) };
}

// pages: [{ id, top, text }]. Vacancies that were not opened stay in the report as unread.
export function linkedinPages(dataDir, pages, { now: fixedNow } = {}) {
  const now = fixedNow ?? new Date(), run = recover(dataDir), dir = run.run_dir;
  if (!run.run_id || run.next_phase !== 'enrich' || !existsSync(join(dir, FILES.parts, 'linkedin.json'))) throw new Error('no LinkedIn run is waiting for pages; start with the cards');
  const read = Object.fromEntries(pages.map(p => [linkedin.jobUrl(p.id), linkedin.parsePage(p, now)]));
  const queued = new Set(queuedItems(dir).map(i => i.url)), unknown = Object.keys(read).filter(u => !queued.has(u));
  if (unknown.length) throw new Error(`these vacancies were not asked for: ${unknown.join(', ')}`);
  if (pages.length) applyPages(dir, read, fixedNow);
  const left = queuedItems(dir);
  if (left.length) applyPages(dir, Object.fromEntries(left.map(i => [i.url, { page_status: 'unchecked' }])), fixedNow);
  const ledgerPath = join(dir, FILES.ledger), ledger = readJson(ledgerPath), row = ledger.sources.find(s => s.source_id === 'linkedin');
  row.opened_pages = pages.length;
  if (left.length) row.reason = joinReasons([row.reason, `без полного текста: ${left.length}`]);
  writeJson(ledgerPath, ledger);
  for (const command of ['normalize', 'dedup']) runPipeline(command, dir, { now: fixedNow });
  return summaryOf(dataDir, { ...run, resumed: true }, ledger);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [dir, command, ...flags] = process.argv.slice(2);
  const fresh = flags.includes('--new'), stdin = () => JSON.parse(readFileSync(0, 'utf8'));
  const COMMANDS = {
    search: { flags: ['--new'], run: d => search(d, { fresh }) },
    paste: { flags: [], run: d => paste(d, stdin()) },
    'linkedin-links': { flags: ['--new'], run: d => linkedinLinks(d, { fresh }) },
    linkedin: { flags: [], run: d => linkedinCards(d, stdin()) },
    'linkedin-pages': { flags: [], run: d => linkedinPages(d, stdin()) },
  };
  const known = Object.hasOwn(COMMANDS, command ?? '') && COMMANDS[command];
  if (!dir || !known || flags.some(f => !known.flags.includes(f))) {
    console.error('usage: node collectors/run.js <data_dir> <search [--new] | paste | linkedin-links [--new] | linkedin | linkedin-pages>');
    process.exit(1);
  }
  try {
    console.log(JSON.stringify(await known.run(resolve(dir)), null, 2));
  } catch (e) {
    console.error(`${e.name}: ${e.message}`);
    process.exit(e.name === 'LockError' ? 4 : 2);
  }
}
