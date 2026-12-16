import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanWindow, scanPlan, plannedSources, applyLedger, reconcileLedger, recordLinks, useCachedLinks, cachedLink, enrichmentQueue, searchFingerprint, emptySources } from '../scripts/sources.js';
import { normalizeProfile } from '../scripts/profile.js';

const NOW = new Date('2026-12-10T12:00:00Z');
const P = normalizeProfile({
  job_title: 'системный аналитик', keywords: ['системный аналитик'],
  platforms: ['hh.ru', { name: 'Habr', domains: ['career.habr.com'] }, 'superjob.ru'], platform_exclusions: ['superjob.ru'],
  telegram_channels: ['analyst_jobs'], threads_queries: ['вакансия аналитик'], discovery_enabled: true,
}).profile;
const day = n => new Date(NOW - n * 864e5).toISOString();
const entry = over => ({ last_attempt_at: day(1), last_successful_scan_at: day(1), last_full_rescan_at: day(2), last_status: 'checked', fingerprint: searchFingerprint(P), queries: {}, ...over });

test('planned sources: Threads + user platforms + Telegram, exclusions respected', () => {
  assert.deepEqual(plannedSources(P), ['threads', 'hh', 'habr', 'telegram']);
});

test('scan window: first run uses first_run_days (threads: threads_first_run_days)', () => {
  assert.deepEqual(scanWindow(undefined, P, NOW, 'hh'), { mode: 'first', since: day(30), reason: 'no successful scan yet' });
  assert.equal(scanWindow(undefined, { ...P, max_vacancy_age_days: 7 }, NOW, 'hh').since, day(7), 'nothing older than the user wants to see is collected');
});

test('scan window: incremental = last successful scan minus overlap', () => {
  const w = scanWindow(entry(), P, NOW, 'hh');
  assert.equal(w.mode, 'incremental');
  assert.equal(w.since, day(4));
});

test('scan window: full rescan by interval and on changed criteria', () => {
  assert.equal(scanWindow(entry({ last_full_rescan_at: day(8) }), P, NOW, 'hh').mode, 'full_rescan');
  const changed = normalizeProfile({ ...P, keywords: ['бизнес-аналитик'] }).profile;
  assert.equal(scanWindow(entry(), changed, NOW, 'hh').reason, 'search criteria changed');
});

test('plan carries per-query watermarks and cursors; Telegram overlap posts', () => {
  const sources = { ...emptySources(), sources: { telegram: entry({ fingerprint: searchFingerprint(P, 'telegram'), queries: { analyst_jobs: { last_successful_scan_at: day(1), watermark: 500, cursor: null } } }) } };
  const plan = scanPlan(P, sources, NOW);
  const tg = plan.find(p => p.source_id === 'telegram');
  assert.deepEqual(tg.queries.map(q => [q.key, q.mode, q.watermark, q.cursor, q.overlap_posts]), [['analyst_jobs', 'incremental', 500, null, 20]]);
  assert.equal(plan.find(p => p.source_id === 'threads').queries[0].key, 'вакансия аналитик');
});

const ledger = sources => ({ schema_version: 1, sources: sources.map(s => ({ pages: 1, found: 0, ...s })) });

test('watermark advances only on a fully checked scan', () => {
  const plan = [{ source_id: 'hh', mode: 'first' }, { source_id: 'habr', mode: 'incremental' }];
  const { sources, changes } = applyLedger(emptySources(), ledger([
    { source_id: 'hh', name: 'hh.ru', status: 'checked' },
    { source_id: 'habr', name: 'Habr', status: 'partial', reason: 'rate limit' },
  ]), plan, P, NOW);
  assert.equal(sources.sources.hh.last_successful_scan_at, NOW.toISOString());
  assert.equal(sources.sources.hh.last_full_rescan_at, NOW.toISOString(), 'first run counts as full scan');
  assert.equal(sources.sources.habr.last_successful_scan_at, null);
  assert.equal(sources.sources.habr.last_attempt_at, NOW.toISOString());
  assert.deepEqual(changes.map(c => c.watermark), ['advanced', 'kept']);
});

test('partial query keeps the old watermark and stores the cursor; checked query advances', () => {
  const start = { ...emptySources(), sources: { telegram: entry({ queries: { a: { last_successful_scan_at: day(1), watermark: 100, cursor: null }, b: { last_successful_scan_at: day(1), watermark: 50, cursor: null } } }) } };
  const { sources } = applyLedger(start, ledger([{ source_id: 'telegram', name: 'TG', status: 'checked', queries: [{ key: 'a', status: 'checked', watermark: 140 }, { key: 'b', status: 'partial', cursor: 61 }] }]), [], P, NOW);
  const { a, b } = sources.sources.telegram.queries;
  assert.deepEqual([a.last_successful_scan_at, a.watermark, a.cursor], [NOW.toISOString(), 140, null]);
  assert.deepEqual([b.last_successful_scan_at, b.watermark, b.cursor], [day(1), 50, 61]);
  assert.equal(sources.sources.telegram.last_successful_scan_at, day(1), 'source not fully checked -> source watermark kept');
});

test('unavailable source records only the attempt', () => {
  const start = { ...emptySources(), sources: { hh: entry() } };
  const { sources } = applyLedger(start, ledger([{ source_id: 'hh', name: 'hh.ru', status: 'unavailable', reason: '403' }]), [], P, NOW);
  assert.equal(sources.sources.hh.last_successful_scan_at, day(1));
  assert.equal(sources.sources.hh.last_status, 'unavailable');
});

const vac = over => ({ url: 'https://hh.ru/vacancy/1', verified_at: day(0.5), availability: { closed_signal: null, page_status: 'ok' }, ...over });

test('link cache: only actually verified links, newest check wins, TTL respected', () => {
  let s = recordLinks(emptySources(), [vac(), vac({ url: 'https://hh.ru/vacancy/2', verified_at: null }), vac({ url: 'https://hh.ru/vacancy/3', availability: { closed_signal: true, page_status: 'ok' } })]);
  assert.deepEqual(Object.keys(s.links), ['https://hh.ru/vacancy/1', 'https://hh.ru/vacancy/3']);
  assert.equal(s.links['https://hh.ru/vacancy/3'].status, 'closed');
  s = recordLinks(s, [vac({ verified_at: day(3), availability: { closed_signal: null, page_status: 'not_found' } })]);
  assert.equal(s.links['https://hh.ru/vacancy/1'].status, 'ok', 'older check does not overwrite');
  assert.ok(cachedLink(s, 'https://hh.ru/vacancy/1', P, NOW));
  assert.equal(cachedLink(s, 'https://hh.ru/vacancy/1', P, new Date(NOW.getTime() + 2 * 864e5)), null);
});

test('enrichment queue: round-robin batches, blocked skipped, pass first, cached links skipped', () => {
  const r = (id, source_id, decision, description = null, page_status = 'unchecked') => ({
    opportunity_id: id, source_id, url: `https://x/${id}`, availability: { page_status }, snapshots: [{ description }], evaluation: { decision },
  });
  const results = [
    ...Array.from({ length: 45 }, (_, i) => r(`hh${String(i).padStart(2, '0')}`, 'hh', i % 2 ? 'pass' : 'needs_review')),
    r('habr1', 'habr', 'pass'), r('habr2', 'habr', 'block'),
    r('tg1', 'telegram', 'pass', 'text', 'unchecked'), r('tg2', 'telegram', 'pass', 'text', 'ok'),
    r('cached', 'telegram', 'pass', 'text', 'unchecked'),
  ];
  const sources = { ...emptySources(), links: { 'https://x/cached': { status: 'ok', checked_at: day(0.1) } } };
  const q = enrichmentQueue({ results }, sources, P, NOW);
  assert.equal(q.total, 47);
  assert.deepEqual(q.rounds.map(x => x.batches.map(b => `${b.source_id}:${b.items.length}`)), [['habr:1', 'hh:20', 'telegram:1'], ['hh:20'], ['hh:5']]);
  assert.equal(q.rounds[0].batches[1].items[0].decision, 'pass');
  assert.equal(q.rounds[0].batches[2].items[0].needs, 'link_check');
});

test('enrichment queue: mirrors without a resolved origin need origin first, a failed search is not repeated', () => {
  const profile = { ...P, platforms: [{ name: 'Talnexa', domains: ['talnexa.ru'], kind: 'aggregator' }] };
  const r = (id, snapshot) => ({
    opportunity_id: id, source_id: 'talnexa', url: `https://talnexa.ru/jobs/${id}`, availability: { page_status: 'ok' },
    snapshots: [{ source_id: 'talnexa', description: 'text', ...snapshot }], evaluation: { decision: 'needs_review' },
  });
  const results = [
    r('new', {}),
    r('template', { origin: { url: 'https://career.habr.com/vacancies/3', page_status: 'ok' } }),
    r('unchecked', { origin: { url: 'https://career.habr.com/vacancies/1', page_status: 'unchecked' } }),
    r('tried', { origin: { url: null, chain: ['https://t.me/habr_career/1'], page_status: 'unchecked' } }),
    r('resolved', { description_from_origin: true, origin: { url: 'https://career.habr.com/vacancies/2', page_status: 'ok' } }),
  ];
  const q = enrichmentQueue({ results }, emptySources(), profile, NOW);
  assert.deepEqual(q.rounds[0].batches[0].items.map(i => `${i.opportunity_id}:${i.needs}`), ['new:origin', 'template:description', 'unchecked:origin']);
});

test('missing channels make coverage partial and retain previous window', () => {
  const p = { ...P, telegram_channels: ['@One', { name: 'Two', link: 'https://t.me/two' }], threads_accounts: ['@Recruiter'] };
  const plan = scanPlan(p, emptySources(), NOW);
  assert.ok(plan[0].queries.some(q => q.key === '@recruiter'));
  assert.equal(plan.at(-1).mode, 'discovery');
  const l = ledger([{ source_id: 'telegram', name: 'TG', status: 'checked', queries: [{ key: 'one', status: 'checked', watermark: 22 }] }]);
  const { sources } = applyLedger(emptySources(), l, plan, p, NOW);
  assert.equal(sources.sources.telegram.last_successful_scan_at, null);
  const next = scanPlan({ ...p, telegram_channels: [...p.telegram_channels, 'three'] }, sources, NOW).find(s => s.source_id === 'telegram');
  assert.deepEqual(next.queries.map(q => q.watermark), [22, null, null]);
  assert.equal(reconcileLedger(l, plan).sources[0].status, 'partial');
  assert.throws(() => reconcileLedger(ledger([...l.sources, ...l.sources]), plan), /duplicate/);
});

test('the search for new platforms is planned only when it is enabled', () => {
  const { discovery_enabled, ...p } = P;
  assert.ok(!scanPlan(p, emptySources(), NOW).some(s => s.source_id === 'discovery'));
});

test('an international site gets no Russian search terms, unless there is nothing else to search', () => {
  const keys = p => scanPlan(p, emptySources(), NOW).find(s => s.source_id === 'himalayas').queries.map(q => q.key);
  const p = { ...P, platforms: ['himalayas.app'], job_title: 'Frontend-разработчик', keywords: ['frontend', 'фронтенд'] };
  assert.deepEqual(keys(p), ['frontend']);
  assert.deepEqual(keys({ ...p, keywords: [] }), ['Frontend-разработчик']);
});

test('discovery cadence, independent cursors and scan depths', () => {
  const p = { ...P, last_full_discovery_date: day(2), threads_vacancy_max_age_days: 8 };
  const plan = scanPlan(p, emptySources(), NOW);
  assert.equal(plan.at(-1).mode, 'not_scheduled');
  const key = p.threads_queries[0];
  const partial = ledger([{ source_id: 'threads', name: 'Threads', status: 'partial', queries: [{ key, status: 'partial', cursor: 'next' }] }]);
  const { sources } = applyLedger(emptySources(), partial, plan, p, NOW);
  assert.equal(scanPlan(p, sources, NOW)[0].queries[0].cursor, 'next');
  assert.equal(scanPlan({ ...p, keywords: ['changed'] }, sources, NOW)[0].queries[0].cursor, null);
  assert.equal(scanWindow(entry({ last_full_rescan_at: day(10) }), p, NOW, 'threads').since, day(8));
});

test('closed verification in cache supplies its verdict and cannot replace a new check', () => {
  const v = vac({ availability: { page_status: 'unchecked' } });
  const sources = { links: { [v.url]: { status: 'closed', checked_at: day(0.5) } } };
  const fresh = vac({});
  useCachedLinks([v, fresh], sources, P, NOW);
  assert.equal(v.availability.closed_signal, true);
  assert.equal(fresh.availability.closed_signal, null);
});

test('only successful queries advance on partial sources and compatible watermarks never regress', () => {
  const profile = { ...P, telegram_channels: ['one', 'two'] };
  const tg = s => scanPlan(profile, s, NOW).find(p => p.source_id === 'telegram');
  const save = (s, status, watermark) => applyLedger(s, ledger([
    { source_id: 'telegram', name: 'Telegram', status, queries: [
      { key: 'one', status: 'checked', watermark }, { key: 'two', status: 'partial', cursor: 99 },
    ] },
  ]), [tg(s)], profile, NOW).sources;
  for (const [prior, lower] of [[100, 98], ['9223372036854775809', '9223372036854775808'], [day(2), day(3)]]) {
    const s = save(save(emptySources(), 'partial', prior), 'partial', lower);
    assert.equal(s.sources.telegram.last_successful_scan_at, null);
    assert.deepEqual(tg(s).queries.map(q => [q.watermark, q.cursor]), [[prior, null], [null, 99]]);
    assert.equal(tg(save(s, 'unavailable', 999)).queries[0].watermark, prior);
    for (const change of [{ salary_gross: true }, { english_level: 'B2' }, { work_permit_countries: ['AM'] }, { telegram_overlap_posts: 30 }]) {
      const [one, two] = scanPlan({ ...profile, ...change }, s, NOW).find(p => p.source_id === 'telegram').queries;
      assert.deepEqual([one.mode, one.watermark, two.cursor], ['full_rescan', null, null]);
    }
  }
});

test('a newly selected channel does not change other windows and stale discovery dates do not override the journal', () => {
  const s = { ...emptySources(), sources: { hh: entry(), discovery: entry() } };
  const plan = scanPlan({ ...P, telegram_channels: ['old', 'new'], last_full_discovery_date: day(15) }, s, NOW);
  assert.equal(plan.find(p => p.source_id === 'hh').mode, 'incremental');
  assert.equal(plan.at(-1).mode, 'not_scheduled');
});

test('a different city triggers a fresh sweep even with the same eligible countries', () => {
  const p = { ...P, geo_preference: 'Yerevan' };
  const previous = entry({ fingerprint: searchFingerprint(p) });
  assert.equal(scanWindow(previous, p, NOW, 'hh').mode, 'incremental');
  assert.equal(scanWindow(previous, { ...p, geo_preference: 'Gyumri' }, NOW, 'hh').mode, 'full_rescan');
});
