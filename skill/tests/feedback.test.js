import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addFeedback, loadFeedback, activeFeedback, feedbackEffects, importApplications, FeedbackError, FEEDBACK_FILE } from '../scripts/feedback.js';
import { dedupVacancies } from '../scripts/dedup.js';
import { normalizeVacancy } from '../scripts/normalize.js';
import { runPipeline, runDataCommand, FILES } from '../scripts/pipeline.js';

const NOW = new Date('2026-12-10T12:00:00Z');
const FIXTURE = fileURLToPath(new URL('./fixtures/run/', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'jss-fb-'));

test('add / list / undo: append-only log, undo is a record, active view excludes undone', () => {
  const dir = tmp();
  const a = addFeedback(dir, { type: 'dismiss', opportunity_id: 'src:hh:1', title: 'Аналитик' }, NOW);
  addFeedback(dir, { type: 'positive', opportunity_id: 'src:hh:2' }, NOW);
  const u = addFeedback(dir, { type: 'undo', ref: a.id }, NOW);
  assert.deepEqual([a.id, u.id], ['fb-1', 'fb-3']);
  const records = loadFeedback(dir);
  assert.equal(records.length, 3);
  assert.deepEqual(activeFeedback(records).map(r => r.id), ['fb-2']);
  assert.throws(() => addFeedback(dir, { type: 'undo', ref: 'fb-1' }, NOW), FeedbackError, 'already undone');
  assert.throws(() => addFeedback(dir, { type: 'undo', ref: 'fb-3' }, NOW), FeedbackError, 'an undo cannot be undone');
});

test('invalid feedback is refused with a reason', () => {
  const dir = tmp();
  assert.throws(() => addFeedback(dir, { type: 'like' }, NOW), /unknown feedback type/);
  assert.throws(() => addFeedback(dir, { type: 'same', opportunity_id: 'src:hh:1' }, NOW), /needs other_id/);
  assert.throws(() => addFeedback(dir, { type: 'exclude_company' }, NOW), /needs company/);
});

test('a corrupt feedback line stops the run instead of being skipped', () => {
  const dir = tmp();
  writeFileSync(join(dir, FEEDBACK_FILE), '{"schema_version":1,"id":"fb-1","at":"2026-12-10T12:00:00.000Z","type":"dismiss","opportunity_id":"src:hh:1"}\n{oops\n');
  assert.throws(() => loadFeedback(dir), /unreadable lines 2/);
});

test('effects: history by identity key, latest pair verdict wins, company exclusion only proposed', () => {
  const dir = tmp();
  addFeedback(dir, { type: 'dismiss', opportunity_id: 'url:example.com/jobs/1' }, NOW);
  addFeedback(dir, { type: 'applied', opportunity_id: 'src:hh:2' }, NOW);
  addFeedback(dir, { type: 'same', opportunity_id: 'src:hh:3', other_id: 'src:getmatch:3' }, NOW);
  addFeedback(dir, { type: 'different', opportunity_id: 'src:getmatch:3', other_id: 'src:hh:3' }, NOW);
  addFeedback(dir, { type: 'exclude_company', company: 'Рога и копыта' }, NOW);
  addFeedback(dir, { type: 'negative', opportunity_id: 'src:hh:5', title: 'Бизнес-аналитик 1С' }, NOW);
  const fx = feedbackEffects(loadFeedback(dir));
  assert.deepEqual(fx.history.map(h => [h.identity_keys[0], h.state]), [['url:example.com/jobs/1', 'dismissed'], ['src:hh:2', 'applied']]);
  assert.deepEqual(fx.links, { same: [], different: [['src:getmatch:3', 'src:hh:3']] });
  assert.deepEqual(fx.proposals, [{ id: 'fb-5', company: 'Рога и копыта', note: null }]);
  assert.deepEqual(fx.examples.negative.map(e => e.title), ['Бизнес-аналитик 1С']);
});

test('importing applications from hh.ru is repeatable and follows the status', () => {
  const dir = tmp();
  const item = (over = {}) => ({ vacancy_id: '200', title: 'Системный аналитик', company: 'Яндекс', status: 'RESPONSE', applied_at: '2026-12-03T10:00:00+03:00', ...over });
  const old = item({ vacancy_id: '7', applied_at: '2013-02-27T10:00:00+03:00' });
  assert.deepEqual(importApplications(dir, [item(), old], NOW), { added: 1, updated: 0, unchanged: 0, too_old: 1 });
  assert.deepEqual(importApplications(dir, [item()], NOW), { added: 0, updated: 0, unchanged: 1, too_old: 0 });
  assert.deepEqual(importApplications(dir, [item({ status: 'DISCARD' })], NOW), { added: 0, updated: 1, unchanged: 0, too_old: 0 });
  const active = activeFeedback(loadFeedback(dir));
  assert.deepEqual(active.map(r => [r.type, r.note]), [['applied', 'hh.ru: отказ, отклик 2026-12-03']]);
  const { opportunities } = dedupVacancies([hh], feedbackEffects(active).history, undefined, {});
  assert.equal(opportunities[0].user_state, 'applied');
  assert.throws(() => importApplications(dir, [item({ vacancy_id: 'x' })], NOW), FeedbackError);
});

const v = (o = {}) => normalizeVacancy({ platform: 'hh.ru', title: 'Системный аналитик', company: 'Яндекс', location: 'Удалённо', posted_date: '2026-11-18T10:00:00Z', ...o }, { now: NOW });
const hh = v({ url: 'https://hh.ru/vacancy/200' });
const gm = v({ platform: 'getmatch', id: 'getmatch_200', url: 'https://getmatch.ru/vacancies/200', posted_date: '2026-11-18T11:00:00Z' });

test('dedup: user "same" merges a possible duplicate, "different" removes the flag', () => {
  const plain = dedupVacancies([hh, gm]);
  assert.equal(plain.opportunities.length, 2);
  const same = dedupVacancies([hh, gm], [], { same: [['src:hh:200', 'src:getmatch:200']], different: [] });
  assert.equal(same.opportunities.length, 1);
  assert.equal(same.opportunities[0].dedup_confidence, 'user_confirmed');
  assert.equal(same.opportunities[0].snapshots.length, 2, 'no data loss');
  const diff = dedupVacancies([hh, gm], [], { same: [], different: [['src:getmatch:200', 'src:hh:200']] });
  assert.equal(diff.opportunities.length, 2);
  assert.ok(diff.opportunities.every(o => o.possible_duplicates.length === 0));
  assert.equal(diff.stats.user_separated_pairs, 1);
});

test('dedup: "different" also forbids a merge by identity keys; "same" never joins two ids of one platform', () => {
  const post = v({ platform: 'telegram', tg_message_link: 'https://t.me/jobs/7', url: 'https://hh.ru/vacancy/200', posted_date: '2026-12-09T09:00:00Z' });
  const r = dedupVacancies([hh, post], [], { same: [], different: [['src:hh:200', 'src:telegram:jobs/7']] });
  assert.equal(r.opportunities.length, 2);
  assert.equal(r.stats.blocked_merges[0].reason, 'user-different');
  const other = v({ url: 'https://hh.ru/vacancy/201' });
  const s = dedupVacancies([hh, other], [], { same: [['src:hh:200', 'src:hh:201']], different: [] });
  assert.equal(s.opportunities.length, 2);
  assert.equal(s.stats.blocked_merges[0].reason, 'platform-id-clash');
});

function newRun() {
  const dataDir = tmp();
  const { run_dir } = runDataCommand('init', dataDir, { now: NOW });
  for (const f of ['profile.snapshot.json', 'raw_vacancies.json', 'assessments.json', 'sources_ledger.json']) cpSync(join(FIXTURE, f), join(run_dir, f));
  return { dataDir, runDir: run_dir };
}
const filtered = dir => JSON.parse(readFileSync(join(dir, FILES.filtered), 'utf8'));

test('pipeline: every non-blocked result is ranked, blocked ones are not; summary counts readiness', () => {
  const { runDir } = newRun();
  const out = runPipeline('all', runDir, { now: NOW });
  const { results } = filtered(runDir);
  for (const r of results) assert.equal(r.ranking === null, r.evaluation.decision === 'block', r.opportunity_id);
  const counted = Object.values(out.evaluate.readiness).reduce((a, n) => a + n, 0);
  assert.equal(counted, out.evaluate.pass + out.evaluate.needs_review);
});

test('pipeline: dismiss via feedback blocks the vacancy (hidden in report); undo restores it', () => {
  const { dataDir, runDir } = newRun();
  const fb = runDataCommand('feedback', dataDir, { now: NOW, action: 'add', fields: { type: 'dismiss', opportunity_id: 'src:hh:1001' } });
  runPipeline('all', runDir, { now: NOW });
  const hit = filtered(runDir).results.find(r => r.opportunity_id === 'src:hh:1001');
  assert.equal(hit.evaluation.blocked_reason, 'dismissed-by-user');
  runDataCommand('feedback', dataDir, { now: NOW, action: 'undo', fields: { ref: fb.added.id } });
  runPipeline('all', runDir, { now: NOW });
  assert.notEqual(filtered(runDir).results.find(r => r.opportunity_id === 'src:hh:1001').evaluation.decision, 'block');
  const list = runDataCommand('feedback', dataDir, { now: NOW, action: 'list' });
  assert.deepEqual(list.active, []);
  assert.deepEqual(list.undone, [fb.added.id]);
});

test('pipeline: company exclusion feedback does not change the profile or decisions by itself', () => {
  const { dataDir, runDir } = newRun();
  const before = readFileSync(join(runDir, FILES.profile), 'utf8');
  runPipeline('all', runDir, { now: NOW });
  const decisions = filtered(runDir).results.map(r => r.evaluation.decision);
  const company = filtered(runDir).results.find(r => r.evaluation.decision === 'pass').company;
  const out = runDataCommand('feedback', dataDir, { now: NOW, action: 'add', fields: { type: 'exclude_company', company } });
  runPipeline('all', runDir, { now: NOW });
  assert.deepEqual(filtered(runDir).results.map(r => r.evaluation.decision), decisions);
  assert.equal(readFileSync(join(runDir, FILES.profile), 'utf8'), before);
  assert.deepEqual(runDataCommand('feedback', dataDir, { now: NOW, action: 'list' }).proposals, [{ id: out.added.id, company, note: null }]);
});
