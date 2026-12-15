import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApplicationError, applicationHistory, companyApplications, importApplications, listApplications, loadApplications, recordPrepared, setStatus, undoStatus } from '../scripts/applications.js';
import { runDataCommand, runPipeline, FILES } from '../scripts/pipeline.js';
import { sha256 } from '../scripts/storage.js';

const NOW = new Date('2026-12-15T12:00:00Z');
const FIXTURE = fileURLToPath(new URL('./fixtures/run/', import.meta.url));
const PROFILE = { job_title: 'Frontend-разработчик', role_aliases: ['Frontend Developer'], keywords: ['vue'] };
const VACANCY = { id: 'hh_1', source_id: 'hh', source_vacancy_id: '1', url: 'https://hh.ru/vacancy/1', title: 'Frontend Developer', company: 'Client' };

function dataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'jso-app-'));
  writeFileSync(join(dir, 'vacancies.jsonl'), [
    { type: 'observation', vacancy: VACANCY },
    { type: 'decision', run_id: 'r', opportunity_id: 'src:hh:1', member_ids: ['hh_1', 'telegram_2'], identity_keys: ['src:hh:1', 'src:telegram:jobs/2'] },
  ].map(r => JSON.stringify(r) + '\n').join(''));
  return dir;
}
function prepared(dir) {
  const folder = '2026-12-15-client', path = join(dir, 'applications', folder), files = { 'posting.md': 'p', 'resume.html': 'h', 'review.md': 'r', 'letter.md': 'letter', 'Name_CV_RU.pdf': 'pdf' };
  mkdirSync(path, { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(join(path, f), text);
  writeFileSync(join(path, 'manifest.json'), JSON.stringify({ vacancy_id: 'hh_1', files: Object.fromEntries(Object.entries(files).map(([f, t]) => [f, sha256(t)])) }));
  recordPrepared(dir, { keys: ['src:hh:1'], vacancy: VACANCY, folder }, NOW);
  return path;
}
const set = (dir, status, over = {}) => setStatus(dir, { status, vacancy_id: 'hh_1', ...over }, NOW);

test('a status is a new line and the history survives a new session', () => {
  const dir = dataDir();
  assert.equal(set(dir, 'applied', { date: '2026-12-10', via: 'email' }).waiting_days, 5);
  set(dir, 'interview', { application_id: 'app-1', note: 'созвон с командой' });
  set(dir, 'interview', { application_id: 'app-1' });
  set(dir, 'rejected', { application_id: 'app-1' });
  const [app] = listApplications(dir, NOW);
  assert.deepEqual([app.id, app.company, app.status, app.applied_on], ['app-1', 'Client', 'rejected', '2026-12-10']);
  assert.deepEqual(app.events.map(e => e.status), ['applied', 'interview', 'interview', 'rejected']);
  assert.equal(readFileSync(join(dir, 'applications.jsonl'), 'utf8').trim().split('\n').length, 4);
});

test('a repeated application is refused under any key of the vacancy', () => {
  const dir = dataDir();
  set(dir, 'applied');
  assert.throws(() => set(dir, 'applied'), /already recorded: Client/);
  assert.throws(() => setStatus(dir, { status: 'applied', vacancy_id: 'telegram_2' }, NOW), /already recorded/);
  assert.throws(() => setStatus(dir, { status: 'applied', company: 'Client', title: 'Frontend', url: 'https://spb.hh.ru/vacancy/1?from=x' }, NOW), /already recorded/);
  set(dir, 'rejected');
  assert.throws(() => set(dir, 'applied'), /already recorded/);
  assert.equal(loadApplications(dir).length, 1);
});

test('wrong input is refused', () => {
  const dir = dataDir();
  for (const [over, reason] of [[{ date: '2026-12-16' }, /wrong date/], [{ date: '2026-02-30' }, /wrong date/], [{ vacancy_id: 'hh_9' }, /no saved vacancy/], [{ vacancy_id: undefined, company: 'X' }, /name the application/], [{ via: 'pigeon' }, /must be one of/]]) {
    assert.throws(() => set(dir, 'applied', over), reason);
  }
  assert.throws(() => set(dir, 'prepared'), ApplicationError);
  assert.throws(() => set(dir, 'withdrawn'), /no application to withdraw/);
  assert.throws(() => set(dir, 'lost'), /must be one of/);
  assert.deepEqual(loadApplications(dir), []);
});

test('undo cancels only the latest status', () => {
  const dir = dataDir();
  set(dir, 'applied');
  set(dir, 'rejected');
  assert.equal(undoStatus(dir, 'app-1', NOW).application.status, 'applied');
  assert.equal(undoStatus(dir, 'app-1', NOW).application, null);
  assert.throws(() => undoStatus(dir, 'app-1', NOW), /no application/);
  assert.equal(set(dir, 'applied').id, 'app-2');
});

test('the sent version is kept as it was, with the user\'s own edits', () => {
  const dir = dataDir(), path = prepared(dir);
  writeFileSync(join(path, 'letter.md'), 'edited letter');
  assert.deepEqual(set(dir, 'applied', { via: 'email' }).events.at(-1).edited, ['letter.md']);
  writeFileSync(join(path, 'letter.md'), 'changed later');
  assert.deepEqual(readdirSync(join(path, 'sent')).sort(), ['Name_CV_RU.pdf', 'letter.md']);
  assert.equal(readFileSync(join(path, 'sent', 'letter.md'), 'utf8'), 'edited letter');
  assert.equal(loadApplications(dir)[0].sent['letter.md'], sha256('edited letter'));
});

test('hh.ru uses the resume saved on the site, so the PDF is not marked as sent', () => {
  const dir = dataDir(), path = prepared(dir);
  set(dir, 'applied', { via: 'hh' });
  assert.deepEqual(readdirSync(join(path, 'sent')), ['letter.md']);
});

test('prepared materials are not an application; giving up hides the vacancy', () => {
  const dir = dataDir();
  prepared(dir);
  assert.deepEqual(applicationHistory(loadApplications(dir)), []);
  assert.deepEqual(companyApplications(loadApplications(dir), { companies: ['Client'], title: 'Frontend', keys: [] }, PROFILE), []);
  set(dir, 'withdrawn');
  assert.equal(applicationHistory(loadApplications(dir))[0].state, 'dismissed');
});

test('roles in one company are compared by the profession, not by the exact title', () => {
  const dir = dataDir();
  set(dir, 'applied');
  const similar = title => companyApplications(loadApplications(dir), { companies: [null, 'ООО «Client»'], title, keys: ['src:hh:2'] }, PROFILE).map(a => a.similar);
  for (const title of ['Vue.js разработчик', 'Middle Front-end Developer', null]) assert.deepEqual(similar(title), [true], title);
  assert.deepEqual(similar('Контент-менеджер'), [false]);
  assert.deepEqual(companyApplications(loadApplications(dir), { companies: ['Other'], title: 'Frontend', keys: [] }, PROFILE), []);
});

test('importing the hh.ru list is repeatable and never replaces what the user recorded', () => {
  const dir = dataDir(), item = (over = {}) => ({ vacancy_id: '1', title: 'Frontend', company: 'Client', status: 'RESPONSE', applied_at: '2026-12-03T10:00:00+03:00', ...over });
  const run = (...items) => { const { unknown_statuses, ...out } = importApplications(dir, items, NOW); return Object.values(out); };
  assert.deepEqual(run(item(), item({ vacancy_id: '7', applied_at: '2013-02-27T10:00:00+03:00' })), [1, 0, 0, 1]);
  assert.deepEqual(run(item()), [0, 0, 1, 0]);
  assert.deepEqual(run(item({ status: 'INVITATION' })), [0, 1, 0, 0]);
  set(dir, 'interview');
  assert.deepEqual(run(item({ status: 'INVITATION' })), [0, 0, 1, 0]);
  assert.deepEqual(run(item({ status: 'DISCARD' })), [0, 1, 0, 0]);
  assert.deepEqual(loadApplications(dir)[0].events.map(e => [e.status, e.date]), [['applied', '2026-12-03'], ['responded', null], ['interview', '2026-12-15'], ['rejected', null]]);
  assert.deepEqual(importApplications(dir, [item({ vacancy_id: '5', status: 'NEW' })], NOW).unknown_statuses, ['NEW']);
  assert.throws(() => run(item({ vacancy_id: 'x' })), ApplicationError);
});

test('an import of a prepared application keeps the sent version', () => {
  const dir = dataDir(), path = prepared(dir);
  importApplications(dir, [{ vacancy_id: '1', title: 'Frontend', company: 'Client', status: 'DISCARD', applied_at: '2026-12-15T09:00:00Z' }], NOW);
  assert.deepEqual(readdirSync(join(path, 'sent')), ['letter.md']);
  assert.deepEqual(loadApplications(dir).map(a => [a.id, a.status]), [['app-1', 'rejected']]);
});

test('a search hides the applied vacancy and asks about a similar role in the company', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jso-app-run-')), { run_dir } = runDataCommand('init', dir, { now: NOW });
  for (const f of ['profile.snapshot.json', 'raw_vacancies.json', 'assessments.json', 'sources_ledger.json']) cpSync(join(FIXTURE, f), join(run_dir, f));
  const results = () => { runPipeline('all', run_dir, { now: NOW }); return JSON.parse(readFileSync(join(run_dir, FILES.filtered), 'utf8')).results; };
  const passed = results().find(r => r.evaluation.decision === 'pass');
  setStatus(dir, { status: 'applied', company: passed.company, title: passed.title, date: '2026-12-01' }, NOW);
  const asked = results().find(r => r.opportunity_id === passed.opportunity_id);
  assert.deepEqual([asked.evaluation.decision, asked.evaluation.review_reasons], ['needs_review', ['applied-similar-role']]);
  runPipeline('report', run_dir, { now: NOW });
  assert.match(readFileSync(join(run_dir, FILES.report), 'utf8'), /уже откликались в эту компанию: .*ждёт ответа, 2026-12-01/);
  undoStatus(dir, 'app-1', NOW);
  setStatus(dir, { status: 'applied', company: passed.company, title: passed.title, url: passed.url }, NOW);
  assert.equal(results().find(r => r.opportunity_id === passed.opportunity_id).evaluation.blocked_reason, 'already-applied');
});
