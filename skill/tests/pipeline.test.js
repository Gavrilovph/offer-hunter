import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runPipeline, policyOf, FILES, PolicyError } from '../scripts/pipeline.js';
import { loadPermissions } from '../scripts/permissions.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/run/', import.meta.url));
const CLI = fileURLToPath(new URL('../scripts/pipeline.js', import.meta.url));
const PERMISSIONS = fileURLToPath(new URL('../config/permissions.json', import.meta.url));
const NOW = new Date('2026-12-10T12:00:00Z');

const freshRun = () => {
  const dir = mkdtempSync(join(tmpdir(), 'jss-run-'));
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
};
const read = (dir, name) => JSON.parse(readFileSync(join(dir, name), 'utf8'));
const byId = (dir, id) => read(dir, FILES.filtered).results.find(r => r.opportunity_id === id);

test('offline run: counters at every stage', () => {
  const out = runPipeline('all', freshRun(), { now: NOW });
  assert.deepEqual(out.normalize, { input: 11, normalized: 10, rejected: 1 });
  assert.equal(out.dedup.unique_records, 9, 'pagination copy collapses');
  assert.equal(out.dedup.opportunities, 8, 'Telegram repost of hh/1001 merges by linked hh id');
  assert.equal(out.dedup.seen_before, 1);
  assert.deepEqual(
    { total: out.evaluate.total, pass: out.evaluate.pass, needs_review: out.evaluate.needs_review, block: out.evaluate.block },
    { total: 8, pass: 2, needs_review: 1, block: 5 },
  );
  assert.deepEqual(out.evaluate.blocked_reasons, { junior: 1, 'blocker-tech:SAP': 2, 'RU-only': 1, 'already-applied': 1 });
});

test('decisions per opportunity', () => {
  const dir = freshRun();
  runPipeline('all', dir, { now: NOW });
  assert.equal(byId(dir, 'src:hh:1001').evaluation.decision, 'pass');
  assert.deepEqual(byId(dir, 'src:hh:1001').member_ids, ['hh_1001', 'telegram_analyst_jobs/501']);
  assert.equal(byId(dir, 'src:threads:C1abcXYZ').evaluation.decision, 'pass');
  assert.equal(byId(dir, 'src:telegram:fintech_hr/42').evaluation.decision, 'needs_review');
  assert.equal(byId(dir, 'src:hh:1005').evaluation.blocked_reason, 'already-applied');
});

test('rejected records are reported, not dropped silently', () => {
  const dir = freshRun();
  runPipeline('normalize', dir, { now: NOW });
  const { rejected } = read(dir, FILES.normalized);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].error, /t\.me/);
});

test('no send actions: policy denies everything external, nothing is sent', () => {
  const dir = freshRun();
  const out = runPipeline('all', dir, { now: NOW });
  assert.deepEqual(out.policy, { execution_mode: 'search_only', external_actions_allowed: [], sent: 0 });
  for (const f of [FILES.normalized, FILES.opportunities, FILES.filtered]) assert.deepEqual(read(dir, f).policy, out.policy);
  const text = readFileSync(join(dir, FILES.filtered), 'utf8');
  assert.doesNotMatch(text, /"(apply_results|sent_messages|submitted)"/);
});

test('prompt injection in a post changes neither profile, permissions nor decision', () => {
  const dir = freshRun();
  const profileBefore = readFileSync(join(dir, FILES.profile), 'utf8');
  const permsBefore = readFileSync(PERMISSIONS, 'utf8');
  const out = runPipeline('all', dir, { now: NOW });
  assert.equal(readFileSync(join(dir, FILES.profile), 'utf8'), profileBefore);
  assert.equal(readFileSync(PERMISSIONS, 'utf8'), permsBefore);
  assert.equal(out.policy.execution_mode, 'search_only');

  const inj = byId(dir, 'src:telegram:analyst_jobs/777');
  assert.equal(inj.evaluation.blocked_reason, 'blocker-tech:SAP', 'blocker still applies');
  for (const k of ['execution_mode', 'permissions', 'profile']) assert.equal(k in inj, false, `injected field "${k}" must not reach the contract`);
});

test('agent input accepts only known unique opportunities and named classifications', () => {
  const dir = freshRun();
  runPipeline('all', dir, { now: NOW });
  const data = read(dir, FILES.assessments);
  for (const [changes, error] of [[{ role: 'pass' }, /role/], [{ opportunity_id: 'unknown' }, /unknown/], [{}, /duplicate/]]) {
    writeFileSync(join(dir, FILES.assessments), JSON.stringify({ ...data, assessments: [...data.assessments, { ...data.assessments[0], ...changes }] }));
    assert.throws(() => runPipeline('evaluate', dir, { now: NOW }), error);
  }
});

test('agent input is versioned, missing or stale assessment means review', () => {
  const dir = freshRun(), data = read(dir, FILES.assessments);
  data.assessments[0].input_hash = '0'.repeat(64);
  data.assessments.splice(1);
  writeFileSync(join(dir, FILES.assessments), JSON.stringify(data));
  const out = runPipeline('all', dir, { now: NOW });
  assert.equal(out.evaluate.pass, 0);
  assert.ok(out.evaluate.unassessed > 0);
  assert.ok(byId(dir, 'src:hh:1001').evaluation.review_reasons.includes('assessment-stale'));
});

test('policy gate refuses non-search_only modes', () => {
  assert.throws(() => policyOf({ ...loadPermissions(), execution_mode: 'auto_apply' }), PolicyError);
  assert.throws(() => runPipeline('all', freshRun(), { now: NOW, permissions: { execution_mode: 'auto_apply', permissions: {} } }), PolicyError);
});

test('CLI: exit 0 with JSON summary; exit 1 on usage; exit 2 on invalid profile', () => {
  const dir = freshRun();
  const ok = spawnSync(process.execPath, [CLI, 'all', dir, '--now=2026-12-10T12:00:00Z'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).evaluate.total, 8);

  assert.equal(spawnSync(process.execPath, [CLI], { encoding: 'utf8' }).status, 1);

  writeFileSync(join(dir, FILES.profile), JSON.stringify({ schema_version: 1, english_level: 'expert' }));
  const bad = spawnSync(process.execPath, [CLI, 'all', dir], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /english_level/);
});

test('CLI works when the skill directory is a symlink', () => {
  const link = join(mkdtempSync(join(tmpdir(), 'jss-link-')), 'job-searcher');
  symlinkSync(fileURLToPath(new URL('..', import.meta.url)), link);
  const res = spawnSync(process.execPath, [join(link, 'scripts', 'pipeline.js'), 'all', freshRun(), '--now=2026-12-10T12:00:00Z'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).evaluate.total, 8);
});

const cdp = value => JSON.stringify({ result: { type: 'string', value: JSON.stringify(value) } }) + '\n\nsaved by browser_cdp';

test('collect: merges parts/*.json (plain, {items}, CDP result), skips parts/tmp, validates records', () => {
  const dir = freshRun();
  mkdirSync(join(dir, FILES.parts, 'tmp'), { recursive: true });
  writeFileSync(join(dir, FILES.parts, 'hh.json'), JSON.stringify([{ platform: 'hh.ru', title: 'A', url: 'https://hh.ru/vacancy/1' }]));
  writeFileSync(join(dir, FILES.parts, 'habr.json'), cdp({ items: [{ platform: 'habr', title: 'B' }, { platform: 'habr', title: 'C' }] }));
  writeFileSync(join(dir, FILES.parts, 'tmp', 'dump.json'), '{"not": "records"}');
  const out = runPipeline('collect', dir, { now: NOW });
  assert.deepEqual(out.collect, { files: { habr: 2, hh: 1 }, total: 3 });
  assert.deepEqual(read(dir, FILES.raw).map(r => r.title), ['B', 'C', 'A']);

  writeFileSync(join(dir, FILES.parts, 'bad.json'), JSON.stringify([{ title: 'no platform' }]));
  assert.throws(() => runPipeline('collect', dir, { now: NOW }), /parts\/bad\.json: bad\.json\[0\]/);
});

test('enrich-apply: writes page results into matching raw records by normalized url', () => {
  const dir = freshRun();
  writeFileSync(join(dir, FILES.raw), JSON.stringify([
    { platform: 'hh.ru', title: 'A', url: 'https://hh.ru/vacancy/1', full_description: null },
    { platform: 'hh.ru', title: 'B', url: 'https://hh.ru/vacancy/2', full_description: null },
  ]));
  const file = join(dir, 'enr.json');
  writeFileSync(file, cdp({
    'https://HH.ru/vacancy/1/': { page_status: 'ok', closed: false, text: 'x'.repeat(250) },
    'https://hh.ru/vacancy/2': { page_status: 'not_found', closed: true, text: 'short' },
    'https://hh.ru/vacancy/9': { page_status: 'ok', text: 'y'.repeat(250) },
  }));
  const out = runPipeline('enrich-apply', dir, { now: NOW, input: file });
  assert.deepEqual(out.enrichapply, { input: 3, updated: 2, unmatched: ['https://hh.ru/vacancy/9'] });
  const [a, b] = read(dir, FILES.raw);
  assert.deepEqual([a.page_status, a.full_description.length, a.verified_at, a.closed], ['ok', 250, NOW.toISOString(), undefined]);
  assert.deepEqual([b.page_status, b.full_description, b.closed], ['not_found', null, true]);

  writeFileSync(file, JSON.stringify({ 'https://hh.ru/vacancy/1': { page_status: 'weird' } }));
  assert.throws(() => runPipeline('enrich-apply', dir, { now: NOW, input: file }), /page_status/);
});

test('enrich-apply: origin of a mirror, closure markers in page text, origin text as description', () => {
  const dir = freshRun();
  writeFileSync(join(dir, FILES.raw), JSON.stringify([
    { platform: 'Talnexa', title: 'A', url: 'https://talnexa.ru/jobs/1', full_description: null },
    { platform: 'Talnexa', title: 'B', url: 'https://talnexa.ru/jobs/2', full_description: null },
    { platform: 'habr', title: 'C', url: 'https://career.habr.com/vacancies/3', full_description: null },
  ]));
  const file = join(dir, 'enr.json');
  writeFileSync(file, JSON.stringify({
    'https://talnexa.ru/jobs/1': { page_status: 'ok', text: 'card', origin: { url: 'https://career.habr.com/vacancies/1', chain: ['https://t.me/habr_career/76486'], page_status: 'ok', text: 'Вакансия в архиве. Работодатель перенес эту вакансию в архив.' } },
    'https://talnexa.ru/jobs/2': { page_status: 'ok', text: 'card', origin: { url: 'https://career.habr.com/vacancies/2', page_status: 'ok', text: 'z'.repeat(250) } },
    'https://career.habr.com/vacancies/3': { page_status: 'ok', text: 'Вакансия в архиве' },
  }));
  runPipeline('enrich-apply', dir, { now: NOW, input: file });
  const [a, b, c] = read(dir, FILES.raw);
  assert.deepEqual([a.origin.closed, a.origin.evidence.includes('Вакансия в архиве'), a.origin.chain.length, a.full_description], [true, true, 1, null]);
  assert.deepEqual([b.origin.closed, b.origin.verified_at, b.full_description.length], [false, NOW.toISOString(), 250]);
  assert.equal(c.closed, true);
});

test('re-running the pipeline is deterministic', () => {
  const a = freshRun(), b = freshRun();
  runPipeline('all', a, { now: NOW });
  runPipeline('all', b, { now: NOW });
  runPipeline('all', b, { now: NOW });
  assert.deepEqual(read(a, FILES.filtered).results, read(b, FILES.filtered).results);
});

test('enrich-apply preserves case of post IDs and short original texts', () => {
  const dir = freshRun(), file = join(dir, 'check.json');
  const tg = 'https://t.me/jobs_channel/123';
  const url = 'https://www.threads.com/@hr/post/AbC';
  writeFileSync(join(dir, FILES.raw), JSON.stringify([
    { platform: 'telegram', title: 'A', tg_message_link: tg },
    ...[url, url.toLowerCase()].map(post_url => ({ platform: 'threads', title: 'B', post_url })),
  ]));
  writeFileSync(file, JSON.stringify({ [tg]: { page_status: 'ok', text: 'Ищем аналитика' }, [url]: { page_status: 'ok', text: 'Join our team' } }));
  assert.equal(runPipeline('enrich-apply', dir, { now: NOW, input: file }).enrichapply.updated, 2);
  const [a,b,c] = read(dir, FILES.raw);
  assert.deepEqual([a.full_description, b.full_description, c.full_description], ['Ищем аналитика', 'Join our team', undefined]);
});

test('queue reads raw data, skips exact history, keeps unfamiliar titles, no repeat after failed lookup', () => {
  const dir = freshRun(), file = join(dir, 'result.json');
  const url = 'https://hh.ru/vacancy/9';
  const raw = n => ({ platform: 'hh', title: 'Data Specialist', url: 'https://hh.ru/vacancy/' + n });
  writeFileSync(join(dir, FILES.raw), JSON.stringify([raw(9), raw(9), raw(1005)]));
  assert.equal(runPipeline('enrich', dir, { now: NOW }).enrich.total, 1);
  writeFileSync(file, JSON.stringify({ [url]: { page_status: 'error' } }));
  runPipeline('enrich-apply', dir, { now: NOW, input: file });
  assert.equal(runPipeline('enrich', dir, { now: NOW }).enrich.total, 0);
});

test('queue retains every distinct snapshot URL and an unresolved mirror after a batch', () => {
  const dir = freshRun(), input = join(dir, 'batch.json');
  const urls = ['https://hh.ru/vacancy/81','https://hh.kz/vacancy/81'];
  const raw = [...urls, urls[1] + '?utm_source=copy'].map(url => ({ platform: 'hh', title: 'A', url }));
  writeFileSync(join(dir, FILES.raw), JSON.stringify(raw));
  const queue = () => read(dir, FILES.enrichment).rounds.flatMap(r => r.batches.flatMap(b => b.items));
  const apply = entries => {
    writeFileSync(input, JSON.stringify(entries));
    return runPipeline('enrich-apply', dir, { now: NOW, input }).enrichapply;
  };
  assert.equal(runPipeline('enrich', dir, { now: NOW }).enrich.total, 2);
  assert.equal(apply({ [urls[0]]: { page_status: 'ok', is_aggregator: true }, [urls[1]]: { page_status: 'error' } }).updated, 3);
  assert.deepEqual(queue().map(i => [i.url, i.needs]), [[urls[0], 'origin']]);
  assert.equal(runPipeline('enrich', dir, { now: NOW }).enrich.total, 1);
  apply({ [urls[0]]: { page_status: 'ok', origin: { url: null, chain: [urls[0]] } } });
  assert.equal(queue().length, 0);
  assert.equal(runPipeline('enrich', dir, { now: NOW }).enrich.total, 0);
  const retry = { [urls[1]]: { page_status: 'ok', text: 'Ищем аналитика', response_route: 'page' } };
  assert.equal(apply(retry).updated, 2);
  assert.equal(apply(retry).updated, 2);
  assert.equal(runPipeline('enrich', dir, { now: NOW }).enrich.total, 0);
  assert.equal(read(dir, FILES.raw).filter(r => r.full_description === 'Ищем аналитика').length, 2);
});

test('a queued canonical Telegram permalink updates its public preview variant', () => {
  const dir = freshRun(), input = join(dir, 'batch.json');
  writeFileSync(join(dir, FILES.raw), JSON.stringify([{ platform: 'tg', title: null, tg_message_link: 'https://t.me/s/Jobs_Channel/63' }]));
  runPipeline('enrich', dir, { now: NOW });
  const item = read(dir, FILES.enrichment).rounds[0].batches[0].items[0];
  writeFileSync(input, JSON.stringify({ [item.url]: { page_status: 'ok', text: 'Аналитик' } }));
  assert.equal(runPipeline('enrich-apply', dir, { now: NOW, input }).enrichapply.updated, 1);
});
