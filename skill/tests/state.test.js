import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPipeline, runDataCommand, FILES, STORE, PRUNE_AFTER_FINISH } from '../scripts/pipeline.js';
import { createRun, recover, loadState, lockPath, PHASES } from '../scripts/state.js';
import { atomicWrite, readJsonl, replaceRunRecords, acquireLock, releaseLock, LockError } from '../scripts/storage.js';
import { aggregateMetrics } from '../scripts/metrics.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/run/', import.meta.url));
const NOW = new Date('2026-12-10T12:00:00Z');
const LATER = new Date('2026-12-10T13:00:00Z');

function newRun(dataDir = mkdtempSync(join(tmpdir(), 'jss-data-')), now = NOW) {
  const { run_dir, run_id } = runDataCommand('init', dataDir, { now });
  for (const f of ['profile.snapshot.json', 'raw_vacancies.json', 'assessments.json', 'sources_ledger.json', 'apply_results.json']) cpSync(join(FIXTURE, f), join(run_dir, f));
  return { dataDir, runDir: run_dir, runId: run_id };
}
const fullRun = (r, now = NOW) => {
  runPipeline('plan', r.runDir, { now });
  runPipeline('all', r.runDir, { now });
  runPipeline('report', r.runDir, { now });
  return runPipeline('finish', r.runDir, { now: LATER });
};

// ---------- storage ----------

test('atomicWrite leaves no temp files and replaces content whole', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jss-'));
  atomicWrite(join(dir, 'a.json'), '1');
  atomicWrite(join(dir, 'a.json'), '2');
  assert.deepEqual(readdirSync(dir), ['a.json']);
  assert.equal(readFileSync(join(dir, 'a.json'), 'utf8'), '2');
});

test('readJsonl reports corrupt lines instead of dropping them silently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jss-'));
  writeFileSync(join(dir, 'x.jsonl'), '{"a":1}\n{broken\n{"a":2}\n');
  const { records, errors } = readJsonl(join(dir, 'x.jsonl'));
  assert.equal(records.length, 2);
  assert.deepEqual(errors.map(e => e.line), [2]);
});

test('lock: second run is refused, stale lock is taken over, foreign release is ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jss-'));
  const p = join(dir, 'run.lock');
  acquireLock(p, { run_id: 'A' }, { now: NOW, staleMs: 3600e3 });
  assert.throws(() => acquireLock(p, { run_id: 'B' }, { now: NOW, staleMs: 3600e3 }), LockError);
  assert.equal(releaseLock(p, 'B'), false);
  const later = acquireLock(p, { run_id: 'B' }, { now: new Date(NOW.getTime() + 2 * 3600e3), staleMs: 3600e3 });
  assert.equal(later.took_over.run_id, 'A');
  assert.equal(releaseLock(p, 'B'), true);
});

// ---------- run manifest ----------

test('two runs on one day get unique ids; the first is never overwritten', () => {
  const a = newRun();
  fullRun(a);
  const b = runDataCommand('init', a.dataDir, { now: NOW });
  assert.equal(a.runId, '2026-12-10');
  assert.equal(b.run_id, '2026-12-10-2');
  assert.ok(existsSync(join(a.runDir, FILES.report)));
});

test('concurrent init while a run is in progress -> LockError', () => {
  const a = newRun();
  assert.throws(() => runDataCommand('init', a.dataDir, { now: NOW }), LockError);
});

test('recovery: next phase after an interruption at every stage', () => {
  const r = newRun();
  assert.equal(recover(r.dataDir).next_phase, 'plan');
  runPipeline('plan', r.runDir, { now: NOW });
  assert.equal(recover(r.dataDir).next_phase, 'collect', 'collect in progress until normalize');
  runPipeline('normalize', r.runDir, { now: NOW });
  assert.equal(recover(r.dataDir).next_phase, 'dedup');
  runPipeline('dedup', r.runDir, { now: NOW });
  assert.equal(recover(r.dataDir).next_phase, 'evaluate');
  runPipeline('evaluate', r.runDir, { now: NOW });
  assert.equal(recover(r.dataDir).next_phase, 'report');
  runPipeline('report', r.runDir, { now: NOW });
  assert.equal(recover(r.dataDir).next_phase, 'finish');
  runPipeline('finish', r.runDir, { now: LATER });
  assert.equal(recover(r.dataDir).next_phase, null);
});

test('recovery: a corrupt artifact is not accepted as completed', () => {
  const r = newRun();
  runPipeline('all', r.runDir, { now: NOW });
  writeFileSync(join(r.runDir, FILES.filtered), '{"schema_version":1, "results": [');
  const s = recover(r.dataDir);
  assert.equal(s.next_phase, 'evaluate');
  assert.match(s.problems[0], /filtered_vacancies\.json corrupt/);
});

test('recovery: an artifact that fails its schema is not accepted', () => {
  const r = newRun();
  runPipeline('all', r.runDir, { now: NOW });
  const f = JSON.parse(readFileSync(join(r.runDir, FILES.filtered), 'utf8'));
  f.policy.sent = 1;
  writeFileSync(join(r.runDir, FILES.filtered), JSON.stringify(f));
  assert.equal(recover(r.dataDir).next_phase, 'evaluate');
});

test('recovery: a corrupt state.json is never trusted', () => {
  const r = newRun();
  writeFileSync(join(r.runDir, 'state.json'), '{"run_id": "x"}');
  const s = recover(r.dataDir);
  assert.equal(s.next_phase, 'init');
  assert.match(s.problems[0], /state\.json unusable/);
});

test('failed step is recorded in the manifest with the error', () => {
  const r = newRun();
  writeFileSync(join(r.runDir, FILES.profile), JSON.stringify({ schema_version: 1 }));
  runPipeline('normalize', r.runDir, { now: NOW });
  writeFileSync(join(r.runDir, FILES.normalized), JSON.stringify({ vacancies: [{ id: 'broken' }], rejected: [] }));
  assert.throws(() => runPipeline('dedup', r.runDir, { now: NOW }));
  const st = loadState(r.runDir);
  assert.equal(st.phases.dedup.status, 'failed');
  assert.equal(st.errors.at(-1).phase, 'dedup');
});

test('collect phase without a ledger is partial, not completed', () => {
  const r = newRun();
  writeFileSync(join(r.runDir, FILES.ledger), '{}');
  runPipeline('normalize', r.runDir, { now: NOW });
  assert.equal(loadState(r.runDir).phases.collect.status, 'partial');
});

test('a missing, invalid or late ledger stops dedup with the actual reason', () => {
  const r = newRun();
  const path = join(r.runDir, FILES.ledger);
  const ledger = readFileSync(path, 'utf8');
  const dedup = () => runPipeline('dedup', r.runDir, { now: NOW });
  assert.throws(dedup, /stale run: redo collect/, 'nothing has been collected yet');

  rmSync(path);
  runPipeline('normalize', r.runDir, { now: NOW });
  assert.throws(dedup, /sources_ledger\.json is missing.*run normalize again/);

  writeFileSync(path, '{}');
  assert.throws(dedup, /sources_ledger\.json is invalid: \$ missing required "schema_version".*run normalize again/);

  writeFileSync(path, ledger);
  assert.throws(dedup, /sources_ledger\.json changed after normalize.*run normalize again/);

  runPipeline('normalize', r.runDir, { now: NOW });
  assert.equal(dedup().dedup.opportunities, 8);
});

test('finish requires a report and is idempotent (no duplicate history or journal rows)', () => {
  const r = newRun();
  runPipeline('all', r.runDir, { now: NOW });
  assert.throws(() => runPipeline('finish', r.runDir, { now: NOW }), /completed report/);
  runPipeline('report', r.runDir, { now: NOW });
  runPipeline('finish', r.runDir, { now: LATER });
  const lines = () => readFileSync(join(r.dataDir, STORE.vacancies), 'utf8').trim().split('\n').length;
  const before = lines();
  const again = runPipeline('finish', r.runDir, { now: LATER });
  assert.equal(again.finish.already_finished, true);
  assert.equal(lines(), before);
  assert.equal(readFileSync(join(r.dataDir, STORE.journal), 'utf8').split('### 2026-12-10\n').length, 2);
  assert.equal(existsSync(lockPath(r.dataDir)), false, 'lock released');
});

test('finish prunes intermediate artifacts; small files stay; report.md stays without a copy', () => {
  const r = newRun();
  mkdirSync(join(r.runDir, FILES.parts, 'tmp'), { recursive: true });
  writeFileSync(join(r.runDir, FILES.parts, 'tmp', 'dump.json'), '{}');
  const out = fullRun(r);
  assert.deepEqual(out.finish.pruned, [FILES.parts, FILES.raw, FILES.normalized, FILES.opportunities, FILES.filtered]);
  for (const f of PRUNE_AFTER_FINISH) assert.equal(existsSync(join(r.runDir, f)), false, f);
  for (const f of ['state.json', FILES.ledger, FILES.plan, FILES.profile, FILES.applyResults, FILES.report]) assert.ok(existsSync(join(r.runDir, f)), f);
  assert.deepEqual(loadState(r.runDir).pruned, out.finish.pruned);
  assert.equal(loadState(r.runDir).status, 'partial');
  assert.equal(recover(r.dataDir).next_phase, null, 'a pruned partial run is finished, not re-collected');
  assert.equal(aggregateMetrics(r.dataDir, { now: LATER, days: 7 }).runs, 1);
});

test('finish removes report.md when the report was copied via --report', () => {
  const r = newRun();
  runPipeline('plan', r.runDir, { now: NOW });
  runPipeline('all', r.runDir, { now: NOW });
  const copy = join(r.dataDir, 'reports', '2026-12-10.md');
  runPipeline('report', r.runDir, { now: NOW, reportPath: copy });
  const out = runPipeline('finish', r.runDir, { now: LATER });
  assert.ok(out.finish.pruned.includes(FILES.report));
  assert.equal(existsSync(join(r.runDir, FILES.report)), false);
  assert.ok(existsSync(copy));
});

test('a pruned run refuses re-evaluation and re-report; finish stays a no-op', () => {
  const r = newRun();
  fullRun(r);
  const stateBefore = readFileSync(join(r.runDir, 'state.json'), 'utf8');
  for (const cmd of ['all', 'evaluate', 'report', 'collect']) assert.throws(() => runPipeline(cmd, r.runDir, { now: LATER }), /pruned after finish/);
  assert.equal(readFileSync(join(r.runDir, 'state.json'), 'utf8'), stateBefore, 'state untouched');
  assert.equal(runPipeline('finish', r.runDir, { now: LATER }).finish.already_finished, true);
});

test('finish: history files, metrics and run status', () => {
  const r = newRun();
  const out = fullRun(r);
  assert.equal(out.finish.status, 'partial', 'telegram partial + linkedin not checked');
  const { records } = readJsonl(join(r.dataDir, STORE.vacancies));
  assert.equal(records.filter(x => x.type === 'observation').length, 10);
  assert.equal(records.filter(x => x.type === 'decision').length, 8);
  const rejected = records.filter(x => x.type === 'rejection');
  assert.deepEqual(rejected.map(x => [x.index, x.source_id]), [[10, 'telegram']]);
  assert.match(rejected[0].error, /direct/);
  assert.ok(!Object.hasOwn(rejected[0], 'raw'));
  const apps = readJsonl(join(r.dataDir, STORE.applications)).records;
  assert.deepEqual(apps.map(a => [a.type, a.sent]), [['draft', false], ['draft', false]]);
  const m = loadState(r.runDir).metrics;
  assert.deepEqual([m.raw, m.rejected, m.opportunities, m.pass, m.needs_review, m.block, m.sent], [11, 1, 8, 2, 1, 5, 0]);
  assert.equal(m.sources.hh.opportunities, 5);
  assert.equal(m.sources.telegram.also_seen, 1, 'TG repost of hh/1001 is attributed to hh, counted as also_seen for telegram');
  assert.deepEqual(m.sources_incomplete, ['telegram', 'linkedin']);
});

test('aggregate metrics over the window', () => {
  const r = newRun();
  fullRun(r);
  const r2 = newRun(r.dataDir);
  fullRun(r2);
  const agg = aggregateMetrics(r.dataDir, { now: LATER, days: 7 });
  assert.equal(agg.runs, 2);
  assert.equal(agg.opened_pages, null);
  assert.equal(agg.runs_without_page_counts, 2);
  assert.equal(agg.opportunities, 16);
  assert.equal(agg.sources.hh.runs, 2);
  assert.equal(agg.sources.telegram.incomplete_runs, 2);
  assert.equal(aggregateMetrics(r.dataDir, { now: new Date('2027-01-30T00:00:00Z'), days: 7 }).runs, 0);
});

test('status/init via data-dir commands refuse a non-search_only policy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jss-'));
  assert.throws(() => runDataCommand('init', dir, { now: NOW, permissions: { execution_mode: 'auto_apply', permissions: {} } }), /search_only/);
  assert.equal(createRun(dir, { now: NOW }).run_id, '2026-12-10');
});

test('edited inputs and missing report copies stop finish before persisting', () => {
  for (const [file, phase] of [[FILES.raw, 'normalize'], [FILES.profile, 'plan'], [FILES.assessments, 'assess'], [FILES.applyResults, 'drafts'], [FILES.ledger, 'report'], [FILES.report, 'report']]) {
    const r = newRun();
    for (const cmd of ['plan', 'all', 'report']) runPipeline(cmd, r.runDir, { now: NOW });
    const path = join(r.runDir, file);
    writeFileSync(path, readFileSync(path, 'utf8') + ' ');
    assert.equal(recover(r.dataDir).next_phase, phase, file);
    assert.throws(() => runPipeline('finish', r.runDir, { now: LATER }), /stale/);
    assert.ok(!existsSync(join(r.dataDir, 'sources.json')));
  }
});

test('a missing assessment or a stale draft is a resumable phase, missing drafts are not', () => {
  const r = newRun();
  for (const cmd of ['plan', 'normalize', 'dedup']) runPipeline(cmd, r.runDir, { now: NOW });
  writeFileSync(join(r.runDir, FILES.assessments), '{"schema_version":1,"assessments":[]}');
  assert.equal(recover(r.dataDir).next_phase, 'assess');
  cpSync(join(FIXTURE, FILES.assessments), join(r.runDir, FILES.assessments));
  runPipeline('evaluate', r.runDir, { now: NOW });
  assert.equal(recover(r.dataDir).next_phase, 'report');
  const drafts = JSON.parse(readFileSync(join(FIXTURE, FILES.applyResults)));
  drafts[0].draft_hash = '0'.repeat(64);
  writeFileSync(join(r.runDir, FILES.applyResults), JSON.stringify(drafts));
  assert.equal(recover(r.dataDir).next_phase, 'drafts');
});

test('corrupt history cannot advance scan state and retry uses start time', () => {
  const r = newRun();
  for (const cmd of ['plan', 'all', 'report']) runPipeline(cmd, r.runDir, { now: NOW });
  const apps = join(r.dataDir, STORE.applications);
  writeFileSync(apps, 'invalid');
  assert.throws(() => runPipeline('finish', r.runDir, { now: LATER }), /corrupt/);
  assert.ok(!existsSync(join(r.dataDir, 'sources.json')));
  assert.ok(!existsSync(join(r.dataDir, STORE.vacancies)));
  writeFileSync(apps, '');
  runPipeline('finish', r.runDir, { now: LATER });
  assert.equal(JSON.parse(readFileSync(join(r.dataDir, 'sources.json'))).sources.hh.last_successful_scan_at, NOW.toISOString());
});

test('managed collect → enrich → apply resumes and invalidates older evaluation', () => {
  const r = newRun(), run = (cmd, extra) => runPipeline(cmd, r.runDir, { now: NOW, ...extra });
  run('plan');
  const parts = join(r.runDir, FILES.parts);
  mkdirSync(parts);
  const url = 'https://hh.ru/vacancy/1009';
  writeFileSync(join(parts, 'hh.json'), JSON.stringify([{ title: 'Необычная роль', platform: 'hh', url }]));
  run('collect');
  assert.equal(recover(r.dataDir).next_phase, 'enrich');
  assert.equal(run('enrich').enrich.total, 1);
  assert.throws(() => run('normalize'), /queue/);
  const input = join(r.runDir, 'enriched.json');
  writeFileSync(input, JSON.stringify({ [url]: { page_status: 'ok', text: 'Ищем системного аналитика', response_route: 'page' } }));
  assert.equal(run('enrich-apply', { input }).remaining, 0);
  assert.equal(recover(r.dataDir).next_phase, 'normalize');
  run('normalize');
  run('dedup');
  assert.equal(recover(r.dataDir).next_phase, 'assess');
});

test('same-day export is unique, restricted to reports and checked before cleanup', () => {
  const a = newRun();
  fullRun(a);
  const b = newRun(a.dataDir);
  runPipeline('plan', b.runDir, { now: NOW });
  runPipeline('all', b.runDir, { now: NOW });
  assert.throws(() => runPipeline('report', b.runDir, { now: NOW, reportPath: join(b.dataDir, 'profile.md') }), /reports directory/);
  const out = runPipeline('report', b.runDir, { now: NOW, reportPath: join(b.dataDir, 'reports', '2026-12-10.md') });
  assert.ok(out.report.path.endsWith('2026-12-10-2.md'));
  assert.match(readFileSync(out.report.path, 'utf8'), /уже встречалась/);
  writeFileSync(out.report.path, 'modified');
  assert.equal(recover(b.dataDir).next_phase, 'report');
  assert.throws(() => runPipeline('finish', b.runDir, { now: LATER }), /report copy/);
  assert.ok(existsSync(join(b.runDir, FILES.raw)));
});

test('metrics distinguish coverage, fresh results, missing assessments and known links', () => {
  const a = newRun();
  const metrics = fullRun(a).finish.metrics;
  assert.deepEqual([metrics.planned_tasks, metrics.checked_tasks, metrics.unassessed, metrics.new_opportunities], [11, 6, 0, 7]);
  const next = fullRun(newRun(a.dataDir)).finish.metrics;
  assert.equal(next.new_opportunities, 4);
  assert.ok(Object.hasOwn(next.phase_seconds, 'evaluate'));
});

const cli = fileURLToPath(new URL('../scripts/pipeline.js', import.meta.url));
const interrupt = fileURLToPath(new URL('./fixtures/interrupt-finish.js', import.meta.url));

test('finish recovers after each shared write, unlock and cleanup operation', () => {
  const prepare = () => {
    const r = newRun();
    mkdirSync(join(r.runDir, FILES.parts));
    writeFileSync(join(r.runDir, FILES.enrichment), '{"total":0}');
    const reportPath = join(r.dataDir, 'reports', r.runId + '.md');
    for (const cmd of ['plan', 'all', 'report']) runPipeline(cmd, r.runDir, { now: NOW, reportPath });
    return { ...r, reportPath };
  };
  const baseline = prepare();
  const expected = runPipeline('finish', baseline.runDir, { now: LATER }).finish;
  const files = [STORE.vacancies, STORE.applications, STORE.journal, 'sources.json'];
  for (const stop of ['in_progress', ...files, 'completed', 'run.lock', ...expected.pruned, 'pruned']) {
    const r = prepare();
    const child = spawnSync(process.execPath, [interrupt, r.runDir, stop], { encoding: 'utf8' });
    assert.equal(child.status, 92, stop + ': ' + child.stderr);
    assert.equal(recover(r.dataDir).next_phase, stop === 'pruned' ? null : 'finish', stop);
    const now = new Date('2026-12-11T09:00Z');
    if (stop === 'sources.json') assert.throws(() => createRun(r.dataDir, { now }), LockError);
    const out = runPipeline('finish', r.runDir, { now }).finish;
    for (const k of ['status', 'metrics', 'profile_updates', 'pruned']) assert.deepEqual(structuredClone(out[k]), structuredClone(expected[k]), stop + ' ' + k);
    for (const f of files) assert.equal(readFileSync(join(r.dataDir, f), 'utf8'), readFileSync(join(baseline.dataDir, f), 'utf8'), stop + ' ' + f);
    assert.equal(readFileSync(r.reportPath, 'utf8'), readFileSync(baseline.reportPath, 'utf8'));
    assert.equal(recover(r.dataDir).next_phase, null);
    assert.ok(!existsSync(lockPath(r.dataDir)));
  }
});

test('simultaneous processes compete for a fresh and a stale lock, previous owner cannot persist', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jss-race-'));
  const init = now => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [cli, 'init', dataDir, '--now=' + now, '--tz=Asia/Yerevan']);
    proc.on('error', reject);
    proc.on('close', resolve);
  });
  for (const now of ['2026-12-09T20:00Z', '2026-12-10T03:00Z']) {
    const codes = await Promise.all([init(now), init(now)]);
    assert.deepEqual(codes.sort(), [0, 4]);
  }
  const old = join(dataDir, 'runs', '2026-12-10');
  const current = recover(dataDir);
  assert.equal(current.run_id, '2026-12-10-2');
  assert.match(loadState(current.run_dir).errors[0].error, /stale lock/);
  assert.throws(() => runPipeline('finish', old), LockError);
  assert.equal(releaseLock(lockPath(dataDir), '2026-12-10'), false);
  assert.equal(existsSync(join(dataDir, STORE.vacancies)), false);
});

test('local date across midnight is fixed by init, including profile updates and retries', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jss-date-'));
  const now = new Date('2026-12-09T20:00Z');
  const {run_dir: dir} = createRun(dataDir, {now, timeZone:'Asia/Yerevan'});
  for (const file of [FILES.profile, FILES.ledger, FILES.raw, FILES.assessments, FILES.applyResults]) cpSync(join(FIXTURE, file), join(dir, file));
  for (const step of ['plan', 'all', 'report']) runPipeline(step, dir, { now: NOW });
  for (let i = 0; i < 2; i++) assert.equal(runPipeline('finish', dir, { now: new Date('2026-12-10T22:00Z') }).finish.profile_updates.last_run_date, '2026-12-10');
  assert.match(readFileSync(join(dataDir, STORE.journal), 'utf8'), /Asia\/Yerevan/);
});

test('legacy finished runs with six phases remain readable and untouched', () => {
  const r = newRun();
  fullRun(r);
  const path = join(r.runDir, 'state.json'), state = loadState(r.runDir);
  for (const name of ['enrich', 'assess', 'drafts']) delete state.phases[name];
  for (const name of ['timezone', 'profile_updates', 'pruned']) delete state[name];
  for (const name of ['planned_tasks', 'checked_tasks', 'unassessed']) delete state.metrics[name];
  const before = JSON.stringify(state);
  writeFileSync(path, before);
  assert.equal(recover(r.dataDir).next_phase, null);
  assert.equal(aggregateMetrics(r.dataDir, { now: LATER }).pass, 2);
  assert.equal(runPipeline('finish', r.runDir).finish.already_finished, true);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('streaming history preserves UTF-8 across chunks, legacy lines and the original corrupt file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jss-jsonl-')), path = join(dir, STORE.vacancies);
  const prefix = '{"run_id":"old", "text":"';
  const old = prefix + 'x'.repeat(65535 - prefix.length) + '🎉Привет"}';
  writeFileSync(path, '{"run_id":"new"}\n'.padEnd(65536, '\n') + old);
  const next = { run_id: 'new', type: 'decision' };
  replaceRunRecords(path, 'new', [next]);
  assert.equal(readFileSync(path, 'utf8'), old + '\n' + JSON.stringify(next) + '\n');
  const bad = old + '\nnull\n{broken';
  writeFileSync(path, bad);
  assert.throws(() => replaceRunRecords(path, 'new', [next]), /corrupt lines 2, 3/);
  assert.equal(readFileSync(path, 'utf8'), bad);
  assert.deepEqual(readdirSync(dir), [STORE.vacancies]);
});

test('full CLI sequence runs alone with no matches, then a new source and changed search criteria', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jss-cli-'));
  let now = NOW.getTime();
  const cmd = (name, dir, ...args) => {
    const child = spawnSync(process.execPath, [cli, name, dir, ...args, '--now=' + new Date(now).toISOString()], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    now += 60000;
    return JSON.parse(child.stdout);
  };
  const profile = { schema_version: 1, job_title: 'Analyst', platforms: ['hh'], platform_exclusions: ['threads'], last_full_discovery_date: '2026-12-09' };
  for (const day of [0, 1]) {
    now = NOW.getTime() + day * 86400000;
    if (day) Object.assign(profile, { work_format: ['remote'], telegram_channels: ['jobs'] });
    const { run_dir: dir, run_id } = cmd('init', dataDir, '--tz=Asia/Yerevan');
    assert.equal(cmd('status', dataDir).next_phase, 'plan');
    writeFileSync(join(dir, FILES.profile), JSON.stringify(profile));
    cmd('plan', dir);
    const plan = JSON.parse(readFileSync(join(dir, FILES.plan), 'utf8'));
    const required = plan.sources.filter(s => s.mode !== 'not_scheduled');
    assert.deepEqual(required.map(s => s.mode), day ? ['full_rescan', 'first'] : ['first']);
    mkdirSync(join(dir, FILES.parts));
    const sources = required.map(({ source_id, queries }) => {
      writeFileSync(join(dir, FILES.parts, source_id + '.json'), '[]');
      return { source_id, name: source_id, pages: 1, found: 0, status: 'checked', queries: queries.map(({key}) => ({ key, status: 'checked' })) };
    });
    writeFileSync(join(dir, FILES.ledger), JSON.stringify({schema_version: 1, sources}));
    assert.equal(cmd('collect', dir).collect.total, 0);
    assert.equal(cmd('enrich', dir).enrich.total, 0);
    cmd('normalize', dir);
    cmd('dedup', dir);
    assert.equal(cmd('status', dataDir).next_phase, 'evaluate');
    assert.equal(cmd('evaluate', dir).evaluate.total, 0);
    assert.equal(cmd('status', dataDir).next_phase, 'report');
    const path = join(dataDir, 'reports', run_id + '.md');
    cmd('report', dir, '--report=' + path);
    const { status, metrics } = cmd('finish', dir).finish;
    assert.equal(status, 'completed');
    assert.deepEqual([metrics.raw, metrics.drafts, metrics.sent, metrics.rejected], [0, 0, 0, 0]);
    assert.deepEqual([metrics.checked_tasks, metrics.planned_tasks, metrics.listing_pages], Array(3).fill(day + 1));
    assert.deepEqual([metrics.phase_seconds.collect, metrics.phase_seconds.assess, metrics.phase_seconds.drafts], [60, 120, 120]);
    assert.equal(readFileSync(path, 'utf8').match(/^## /gm).length, 8);
    assert.equal(cmd('status', dataDir).next_phase, null);
    assert.equal(cmd('finish', dir).finish.already_finished, true);
  }
});

test('enrichment timing includes time between batches, verification metrics count distinct URLs', () => {
  const r = newRun(), run = (cmd, min, args) => runPipeline(cmd, r.runDir, { now: new Date(NOW.getTime() + min * 60000), ...args });
  run('plan', 0);
  const urls = ['https://hh.ru/vacancy/20','https://hh.ru/vacancy/21'];
  const parts = join(r.runDir, FILES.parts);
  mkdirSync(parts);
  writeFileSync(join(parts, 'hh.json'), JSON.stringify(urls.map(url => ({platform: 'hh', title: 'Analyst', url }))));
  run('collect', 2);
  run('enrich', 3);
  const input = join(r.runDir, 'batch.json');
  urls.forEach((url, i) => {
    const origin = { url: 'https://example.org/jobs/3', page_status: 'ok', text: 'Проектирование API' };
    writeFileSync(input, JSON.stringify({ [url]: { page_status: 'ok', is_aggregator: true, origin } }));
    run('enrich-apply', 4 + i, { input });
  });
  writeFileSync(join(r.runDir, FILES.assessments), '{"schema_version":1,"assessments":[]}');
  writeFileSync(join(r.runDir, FILES.applyResults), '[]');
  run('all', 7);
  run('report', 8);
  const m = run('finish', 9).finish.metrics;
  assert.deepEqual([m.enriched_urls, m.origins, m.origin_checks], [2, 1, 1]);
  assert.deepEqual([m.phase_seconds.collect, m.phase_seconds.enrich], [120, 120]);
  assert.equal(m.unassessed, 2);
});

test('no scheduled searches need no parts directory, positive ledger counts cannot silently disappear', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jss-empty-'));
  const { run_dir: dir } = createRun(dataDir, { now: NOW });
  const run = command => runPipeline(command, dir, { now: NOW });
  writeFileSync(join(dir, FILES.profile), JSON.stringify({
    schema_version: 1, platform_exclusions: ['threads'], last_full_discovery_date: '2026-12-09',
  }));
  run('plan');
  assert.throws(() => run('collect'), /no collection parts/);
  writeFileSync(join(dir, FILES.ledger), JSON.stringify({ schema_version: 1,
    sources: [{ source_id: 'hh', name: 'hh', status: 'checked', found: 1, pages: 1 }],
  }));
  assert.throws(() => run('collect'), /empty collection/);
  writeFileSync(join(dir, FILES.ledger), '{"schema_version":1,"sources":[]}');
  for (const step of ['collect', 'enrich', 'normalize', 'dedup', 'evaluate', 'report']) run(step);
  const { status, metrics } = run('finish').finish;
  assert.equal(status, 'completed');
  assert.deepEqual([metrics.raw, metrics.planned_tasks, metrics.checked_tasks, metrics.sent], [0, 0, 0, 0]);
  assert.equal(readJsonl(join(dataDir, STORE.vacancies)).records.length, 0);
});

test('one missed channel out of ten keeps its window through finish and the next plan', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jss-tg-'));
  const dir = createRun(dataDir, { now: NOW }).run_dir;
  const profile = { schema_version: 1, job_title: 'Analyst', platforms: [], platform_exclusions: ['threads'],
    last_full_discovery_date: '2026-12-09', telegram_channels: Array.from({ length: 10 }, (_, i) => 'channel' + i) };
  const write = (file, data) => writeFileSync(join(dir, file), JSON.stringify(data));
  write(FILES.profile, profile);
  const run = cmd => runPipeline(cmd, dir, { now: NOW });
  run('plan');
  const queries = profile.telegram_channels.slice(0, 9).map(key => ({ key, status: 'checked', watermark: 100 }));
  write(FILES.ledger, { schema_version: 1, sources: [
    { source_id: 'telegram', name: 'Telegram', found: 0, status: 'checked', pages: 9, opened_pages: 11, queries },
  ] });
  for (const step of ['collect', 'enrich', 'normalize', 'dedup', 'evaluate', 'report']) run(step);
  const { status, metrics } = run('finish').finish;
  assert.equal(status, 'partial');
  assert.deepEqual([metrics.planned_tasks, metrics.checked_tasks, metrics.listing_pages, metrics.opened_pages], [10, 9, 9, 11]);
  assert.deepEqual(metrics.missing_page_counts, []);
  assert.deepEqual(Object.keys(metrics.phase_seconds), PHASES);
  assert.match(readFileSync(join(dir, FILES.report), 'utf8'), /channel9/);
  assert.equal(aggregateMetrics(dataDir, { now: LATER }).opened_pages, 11);
  const tomorrow = new Date(NOW.getTime() + 86400000);
  const next = createRun(dataDir, { now: tomorrow }).run_dir;
  writeFileSync(join(next, FILES.profile), JSON.stringify(profile));
  runPipeline('plan', next, { now: tomorrow });
  const tg = JSON.parse(readFileSync(join(next, FILES.plan))).sources.find(s => s.source_id === 'telegram');
  assert.equal(tg.queries.filter(q => q.mode === 'incremental' && q.watermark === 100).length, 9);
  assert.equal(tg.queries.find(q => q.key === 'channel9').mode, 'first');
});

test('bulk duplicates use one check and one assessment per HH id through finish', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jss-bulk-'));
  const dir = createRun(dataDir, { now: NOW }).run_dir;
  const run = (cmd, options) => runPipeline(cmd, dir, { now: NOW, ...options });
  const write = (file, data) => writeFileSync(join(dir, file), JSON.stringify(data));
  write(FILES.profile, { schema_version: 1, job_title: 'Analyst', platforms: ['hh'], platform_exclusions: ['threads'],
    last_full_discovery_date: '2026-12-09' });
  run('plan');
  mkdirSync(join(dir, FILES.parts));
  const urls = ['https://hh.ru/vacancy/100', 'https://hh.ru/vacancy/200'];
  write('parts/hh.json', Array.from({ length: 1000 }, (_, i) => ({
    platform: 'hh.ru', title: 'Analyst', company: 'Agency', published_at: '2026-12-09', url: urls[i % 2],
  })));
  write(FILES.ledger, { schema_version: 1, sources: [{ source_id: 'hh', name: 'HH', status: 'checked',
    pages: 10, opened_pages: 12, found: 1000, queries: [{ key: 'Analyst', status: 'checked' }] }] });
  assert.equal(run('collect').collect.total, 1000);
  assert.equal(recover(dataDir).next_phase, 'enrich');
  assert.equal(run('enrich').enrich.total, 2);
  const body = 'Analyst working on REST API contracts';
  const input = join(dir, 'batch.json');
  write('batch.json', Object.fromEntries(urls.map(url => [url, { page_status: 'ok', text: body, response_route: 'page' }])));
  assert.equal(run('enrich-apply', { input }).remaining, 0);
  assert.equal(recover(dataDir).next_phase, 'normalize');
  run('normalize');
  run('dedup');
  assert.equal(recover(dataDir).next_phase, 'assess');
  const ops = JSON.parse(readFileSync(join(dir, FILES.opportunities))).opportunities;
  assert.equal(ops.length, 2);
  write(FILES.assessments, { schema_version: 1, assessments: ops.map(o => ({
    opportunity_id: o.opportunity_id, input_hash: o.input_hash, role: 'match', requirements: 'match', summary: body,
    evidence: ['role', 'requirements'].map(criterion => ({ criterion, classification: 'match', quote: body,
      snapshot_id: o.snapshots[0].snapshot_id || o.snapshots[0].id })),
  })) });
  assert.equal(recover(dataDir).next_phase, 'evaluate');
  run('evaluate');
  const { results } = JSON.parse(readFileSync(join(dir, FILES.filtered)));
  write(FILES.applyResults, results.filter(r => r.evaluation.decision === 'pass').map(({ opportunity_id, draft_hash }) => ({
    opportunity_id, draft_hash, action: 'manual_required', cover_letter_draft: 'I design REST API contracts.',
    cover_letter_sent: false, tg_hr_message_sent: false, applied_at: null,
  })));
  run('report');
  const { metrics: m } = run('finish').finish;
  assert.deepEqual([m.raw, m.duplicates, m.opportunities, m.enriched_urls, m.opened_pages], [1000, 998, 2, 2, 12]);
  assert.equal(m.sources.hh.opened_pages, 12);
  assert.deepEqual([m.unassessed, m.block, m.pass + m.needs_review, m.drafts, m.sent], [0, 0, 2, m.pass, 0]);
  assert.equal(readJsonl(join(dataDir, STORE.vacancies)).records.filter(x => x.type === 'decision').length, 2);
  assert.equal(recover(dataDir).next_phase, null);
});

test('a whole source missing from a nonempty collection cannot advance its scan window', () => {
  const r = newRun();
  const path = join(r.runDir, FILES.ledger);
  const ledger = JSON.parse(readFileSync(path));
  const absent = ledger.sources.find(s => s.source_id === 'geekjob');
  Object.assign(absent, { found: 3, queries: [{ key: 'Analyst', status: 'checked', watermark: 123 }] });
  writeFileSync(path, JSON.stringify(ledger));
  const { metrics } = fullRun(r).finish;
  assert.equal(metrics.sources.geekjob.status, 'partial');
  assert.equal(metrics.sources.hh.status, 'checked');
  assert.match(readFileSync(join(r.runDir, FILES.report), 'utf8'), /карточки источника отсутствуют/);
  const { sources } = JSON.parse(readFileSync(join(r.dataDir, 'sources.json')));
  assert.equal(sources.geekjob.last_successful_scan_at, null);
  assert.equal(sources.geekjob.queries.Analyst.watermark, null);
  assert.equal(sources.hh.last_successful_scan_at, NOW.toISOString());
});
