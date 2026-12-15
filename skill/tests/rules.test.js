import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setStatus } from '../scripts/applications.js';
import { addFeedback } from '../scripts/feedback.js';
import { normalizeVacancy } from '../scripts/normalize.js';
import { loadRules, moveValue } from '../scripts/rules-log.js';
import { accept, decline, log, preview, propose, review, undo } from '../scripts/rules.js';
import { appendJsonl } from '../scripts/storage.js';
import { confirm, importFile, loadSearch, setSearch } from '../scripts/user-profile.js';

const NOW = new Date('2026-12-15T12:00:00Z');
const SEARCH = { job_title: 'Frontend-разработчик', core_stack: ['Vue'], role_exclusions: ['intern'], user_blockers_tech: ['React', 'Angular'], vacancy_languages: ['ru'], max_vacancy_age_days: 7 };
const TITLES = { 1: 'Frontend-разработчик', 2: 'HTML-верстальщик', 3: 'Верстальщик сайтов', 4: 'Верстальщик писем', 5: 'Верстальщик', 6: 'Верстальщик лендингов', 7: 'Vue-разработчик', 8: 'Frontend-разработчик (React)' };
const TEXT = { 7: 'Разрабатывать интерфейсы на Vue 3.', 8: 'Обязателен опыт с React от года.' };

// Eight saved vacancies. `assessed` adds quoted evidence: { id: [[criterion, classification, quote, term], …] }
const FIT = [['role', 'match', 'на Vue 3'], ['requirements', 'match', 'на Vue 3'], ['language', 'primary', 'интерфейсы', 'ru']];
function workspace(texts = TEXT, assessed = { 7: FIT }) {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-rules-'));
  setSearch(dir, SEARCH);
  const vacancies = Object.entries(TITLES).map(([id, title]) => normalizeVacancy({
    platform: 'hh.ru', source_vacancy_id: id, url: `https://hh.ru/vacancy/${id}`, title, company: `Компания ${id}`, work_format: 'remote',
    full_description: texts[id] || 'Верстать страницы по макетам.', published_at: '2026-12-14T09:00:00Z', page_status: 'ok', verified_at: '2026-12-15T09:00:00Z', response_route: 'page',
  }, { now: new Date('2026-12-15T09:00:00Z') }));
  appendJsonl(join(dir, 'vacancies.jsonl'), vacancies.map(v => ({ type: 'observation', run_id: '2026-12-15', observed_at: v.discovered_at, vacancy: v })));
  const run = join(dir, 'runs/2026-12-15');
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, 'assessments.json'), JSON.stringify({ schema_version: 1, assessments: Object.entries(assessed).map(([id, evidence]) => ({
    opportunity_id: `src:hh:${id}`, input_hash: 'a'.repeat(64), role: 'match', requirements: 'match', summary: 'Vue',
    evidence: evidence.map(([criterion, classification, quote, term]) => ({ snapshot_id: vacancies[id - 1].id, criterion, classification, quote, ...(term ? { term } : {}) })),
  })) }));
  return dir;
}
const hide = (dir, ids, type = 'dismiss') => ids.map(id => addFeedback(dir, { type, opportunity_id: `src:hh:${id}`, title: TITLES[id], note: 'вёрстка' }, NOW).id);
const ids = list => list.first.map(x => x.opportunity_id);
const EXCLUDE = { setting: 'role_exclusions', add: ['верстальщик'], why: 'Скрыта вёрстка' };

test('a proposal shows its effect and changes nothing until it is accepted; undo brings the settings and the result back', () => {
  const dir = workspace(), file = join(dir, 'profile/search.json'), before = readFileSync(file, 'utf8');
  const p = propose(dir, { ...EXCLUDE, basis: 'user' }, NOW);
  assert.deepEqual([p.current, p.proposed, p.effect], [['intern'], ['intern', 'верстальщик'], 'exact']);
  assert.deepEqual([p.checked, p.shown_before, p.shown_after], [8, 7, 2]);
  assert.deepEqual(ids(p.hidden).sort(), ['2', '3', '4', '5', '6'].map(id => `src:hh:${id}`));
  assert.equal(p.returned.total, 0);
  assert.equal(readFileSync(file, 'utf8'), before, 'a proposal is not a change');

  accept(dir, p.proposal, NOW);
  assert.deepEqual(loadSearch(dir).role_exclusions, ['intern', 'верстальщик']);
  assert.throws(() => accept(dir, p.proposal, NOW), /already accepted/);
  undo(dir, p.proposal, NOW);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.throws(() => undo(dir, p.proposal, NOW), /already undone/);
  const again = propose(dir, { ...EXCLUDE, basis: 'user' }, NOW);
  assert.deepEqual([again.shown_before, again.hidden.total], [7, 5], 'the earlier result is back');
});

test('a saved assessment counts in the preview, and age is not an effect of the change', () => {
  const dir = workspace(), later = new Date('2026-12-28T12:00:00Z');
  const p = propose(dir, { setting: 'user_blockers_tech', remove: ['React'], basis: 'user', why: 'Готов к React' }, later);
  assert.equal(p.effect, 'partly', 'Claude has to read the vacancies again');
  assert.deepEqual(ids(p.returned), ['src:hh:8']);
  const w = propose(dir, { setting: 'salary_floor', to: 100000, basis: 'user', why: 'Подняла порог' }, later);
  assert.equal(w.checked, 8);
  assert.equal(propose(dir, { setting: 'keywords', to: ['vue'], basis: 'user', why: 'Только Vue' }, later).effect, 'next_search');
});

test('a change of weights shows new places, and new scores even when the order stays', () => {
  const text = 'Разрабатывать интерфейсы на Vue 3. Нужен Docker. Плюсом будет Kafka.';
  const skill = (classification, term) => ['skill', classification, term, term];
  const dir = workspace({ 1: text, 7: text }, { 1: [...FIT, skill('required', 'Vue'), skill('required', 'Docker'), skill('optional', 'Kafka')], 7: [...FIT, skill('required', 'Docker'), skill('optional', 'Vue')] });
  importFile(dir, { skills: [{ name: 'Vue', aliases: [], level: 'working' }] }, NOW);
  confirm(dir, ['sk-1'], NOW);
  const weights = { role: 25, mandatory_skills: 30, experience: 15, geo_format: 15, salary: 10, desirable_skills: 5 };
  const effect = over => propose(dir, { setting: 'rank_weights', to: { ...weights, ...over }, basis: 'user', why: 'Веса' }, NOW).reranked.first.filter(r => /:[17]$/.test(r.opportunity_id));
  for (const r of effect({ role: 40 })) { assert.equal(r.place[0], r.place[1]); assert.notEqual(r.fit_score[0], r.fit_score[1]); }
  const swapped = effect({ mandatory_skills: 5, desirable_skills: 30 });
  assert.equal(swapped.length, 2);
  assert.ok(swapped.every(r => r.place[0] !== r.place[1]), JSON.stringify(swapped));
});

test('feedback becomes a basis from five unused decisions in one direction', () => {
  const dir = workspace(), refs = hide(dir, [2, 3, 4, 5]);
  const ask = (refs, over = {}) => propose(dir, { ...EXCLUDE, basis: 'feedback', refs, ...over }, NOW);
  assert.throws(() => ask(refs), /4 of 5/);
  assert.throws(() => ask([...refs, refs[0]]), /4 of 5/, 'one decision is counted once');
  const [liked] = hide(dir, [7], 'positive');
  assert.throws(() => ask([...refs, liked]), /different directions/);
  assert.throws(() => ask([...refs, 'fb-99']), /cannot be used as a basis: fb-99/);
  refs.push(...hide(dir, [6]));
  const p = ask(refs);
  assert.deepEqual([p.checked, p.hidden.total], [3, 0], 'vacancies hidden by the user are not counted as an effect');
  assert.deepEqual(p.examples.map(x => [x.before.decision, x.after.decision]), Array(5).fill(['needs_review', 'block']), 'but they show that the rule works');
  accept(dir, p.proposal, NOW);
  assert.equal(review(dir, NOW).unused, 1);
  assert.throws(() => ask(refs, { add: ['вёрстка'] }), /cannot be used as a basis/, 'the same decisions are not used twice');
});

test('a declined proposal does not come back without new cases, unless the user asks', () => {
  const dir = workspace(), refs = hide(dir, [1, 2, 3, 4, 5]);
  const p = propose(dir, { ...EXCLUDE, basis: 'feedback', refs }, NOW);
  assert.throws(() => propose(dir, { ...EXCLUDE, basis: 'feedback', refs }, NOW), /already proposed as/);
  decline(dir, p.proposal, NOW);
  assert.throws(() => accept(dir, p.proposal, NOW), /already declined/);
  assert.throws(() => propose(dir, { ...EXCLUDE, basis: 'feedback', refs: [...refs, ...hide(dir, [6])] }, NOW), /needs 5 new cases/);
  assert.deepEqual(loadSearch(dir).role_exclusions, ['intern']);
  assert.ok(propose(dir, { ...EXCLUDE, basis: 'user' }, NOW).proposal);
});

test('replies of employers need ten finished applications', () => {
  const dir = workspace();
  const refs = Array.from({ length: 10 }, (_, i) =>
    setStatus(dir, { status: 'applied', company: `Работодатель ${i}`, title: 'Frontend-разработчик', url: `https://example.com/${i}` }, NOW).id);
  const ask = () => propose(dir, { setting: 'salary_floor', to: 90000, basis: 'replies', refs, why: 'Отказы' }, NOW);
  refs.slice(1).forEach(id => setStatus(dir, { status: 'rejected', application_id: id }, NOW));
  assert.throws(ask, /cannot be used as a basis: app-1$/);
  assert.equal(review(dir, NOW).replies.finished, 9);
  setStatus(dir, { status: 'rejected', application_id: refs[0] }, NOW);
  assert.ok(ask().proposal);
});

test('every change of the settings is logged, a direct one too, and can be undone in any order', () => {
  const dir = workspace();
  setSearch(dir, { core_stack: ['Vue', 'Nuxt'] });
  setSearch(dir, { core_stack: ['Nuxt'], salary_floor: 80000 });
  assert.equal(loadRules(dir).length, 3);
  setSearch(dir, { salary_floor: 80000 });
  assert.equal(loadRules(dir).length, 3, 'nothing changed, nothing to log');
  undo(dir, 'rule-2', NOW);
  assert.deepEqual(loadSearch(dir).core_stack, [], 'Nuxt came with the undone change, Vue was removed later');
  undo(dir, 'rule-3', NOW);
  assert.deepEqual(loadSearch(dir).core_stack, ['Vue']);
  assert.equal(Object.hasOwn(loadSearch(dir), 'salary_floor'), false, 'a setting that was not set is removed');
  assert.deepEqual(log(dir).changes.map(c => [c.id, c.by, c.undone]).slice(0, 4), [['rule-5', 'undo', false], ['rule-4', 'undo', false], ['rule-3', 'direct', true], ['rule-2', 'direct', true]]);
});

test('a later change of a single value has to be undone first', () => {
  const dir = workspace();
  setSearch(dir, { salary_floor: 80000 });
  setSearch(dir, { salary_floor: 100000 });
  assert.throws(() => undo(dir, 'rule-2', NOW), /changed since then/);
  const p = propose(dir, { setting: 'salary_floor', to: 120000, basis: 'user', why: 'Выше' }, NOW);
  setSearch(dir, { salary_floor: 90000 });
  assert.throws(() => preview(dir, p.proposal, NOW), /changed since then/);
  assert.equal(loadSearch(dir).salary_floor, 90000);
});

test('an added item returns to its place in the list', () => {
  const move = { setting: 'core_stack', from: ['Vue'], to: ['Nuxt', 'Vue'] };
  assert.deepEqual(moveValue(move, ['Vue', 'Vite']), ['Nuxt', 'Vue', 'Vite']);
  assert.deepEqual(moveValue(move, ['Vite']), ['Vite', 'Nuxt']);
});

test('only search settings can be proposed, and only real changes', () => {
  const dir = workspace(), ask = input => propose(dir, { basis: 'user', why: 'проверка', ...input }, NOW);
  for (const setting of ['skills', 'experience_years', 'history', 'submit_applications']) assert.throws(() => ask({ setting, to: [] }), /not a search setting/, setting);
  assert.throws(() => ask({ setting: 'salary_floor', to: 'много' }), /salary_floor/);
  assert.throws(() => ask({ setting: 'rank_weights', to: { role: 100 } }), /mandatory_skills/);
  assert.throws(() => ask({ setting: 'role_exclusions', add: ['intern'] }), /already has this value/);
  assert.throws(() => ask({ setting: 'role_exclusions', remove: ['lead'] }), /does not contain lead/);
  assert.throws(() => ask({ setting: 'role_exclusions', add: ['lead'], basis: 'guess' }), /unknown basis/);
  assert.throws(() => ask({ setting: 'role_exclusions', add: ['lead'], why: ' ' }), /needs "why"/);
  assert.equal(loadRules(dir).length, 1, 'a refused proposal leaves no trace');
});

test('CLI: exit 1 on usage, exit 2 on a refusal', () => {
  const dir = workspace(), cli = fileURLToPath(new URL('../scripts/rules.js', import.meta.url));
  const run = (args, input) => spawnSync(process.execPath, [cli, dir, ...args], { encoding: 'utf8', input });
  assert.equal(run([]).status, 1);
  assert.equal(run(['accept']).status, 1);
  assert.equal(run(['accept', 'rule-9']).status, 2);
  const out = run(['propose'], JSON.stringify({ ...EXCLUDE, basis: 'user' }));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(run(['log']).stdout).pending[0].id, JSON.parse(out.stdout).proposal);
});
