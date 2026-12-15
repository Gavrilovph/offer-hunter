import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { INTERVIEW, profileStatus, setSearch, setContacts, writeSnapshot, importFile, confirm } from '../scripts/user-profile.js';
import { runDataCommand, runPipeline } from '../scripts/pipeline.js';
import { diagnose } from '../scripts/doctor.js';
import { assertValid, loadSchema } from '../scripts/validate.js';
import { RESUME_DRAFT } from './fixtures/resume-draft.js';

const CLI = fileURLToPath(new URL('../scripts/user-profile.js', import.meta.url));
const NOW = new Date('2026-12-15T12:00:00Z');
const SEARCH = {
  job_title: 'Frontend-разработчик', role_aliases: ['Frontend Developer'], keywords: ['Vue'],
  core_stack: ['Vue'], user_blockers_tech: ['Angular'], semantic_rules: [], geo_exclusions: ['RU-only'], work_permit_countries: ['AM'],
  salary_floor: null, salary_currency: null, salary_period: null, salary_gross: null, show_no_salary: true,
  experience_level: 'mid', work_format: ['remote'], office_locations: [], geo_preference: 'Ереван', vacancy_languages: ['ru', 'en'], english_level: 'C1',
  role_exclusions: [], employer_exclusions: [], user_blockers_global: [],
  platforms: ['hh.ru'], platform_exclusions: ['threads'], telegram_channels: [], timezone: 'Asia/Yerevan',
};
const newDir = () => mkdtempSync(join(tmpdir(), 'jso-profile-'));
const withResume = () => {
  const dir = newDir();
  const resume = join(dir, 'resume.pdf');
  writeFileSync(resume, 'resume');
  importFile(dir, { ...RESUME_DRAFT, sources: [{ file: resume, kind: 'resume' }] }, NOW);
  return dir;
};

test('interview questions use real search settings and each setting once', () => {
  assertValid('interview', INTERVIEW);
  const fields = INTERVIEW.questions.flatMap(q => q.fields);
  assert.equal(new Set(fields).size, fields.length);
  for (const f of fields) assert.ok(Object.hasOwn(loadSchema('profile').properties, f), f);
});

test('an empty profile asks the first questions; a new session continues after the answered ones', () => {
  const dir = newDir();
  const first = profileStatus(dir);
  assert.equal(first.ready, false);
  assert.equal(first.settings.next[0].id, INTERVIEW.questions[0].id);
  setSearch(dir, { job_title: 'Frontend-разработчик', role_aliases: [], keywords: ['Vue'] });
  const second = profileStatus(dir);
  assert.equal(second.settings.next[0].id, INTERVIEW.questions[1].id);
  assert.equal(second.settings.answered, 1);
});

test('null counts as an answer, a missing field does not', () => {
  const dir = newDir();
  setSearch(dir, { salary_floor: null, salary_currency: null, salary_period: null, salary_gross: null });
  assert.ok(profileStatus(dir).settings.open.includes('salary'));
  setSearch(dir, { show_no_salary: true });
  assert.ok(!profileStatus(dir).settings.open.includes('salary'));
});

test('search settings reject typos, invalid values and skills, and keep the previous file', () => {
  const dir = newDir();
  setSearch(dir, { experience_level: 'mid' });
  const before = readFileSync(join(dir, 'profile/search.json'), 'utf8');
  for (const patch of [{ salary_flor: 1 }, { experience_level: 'middle' }, { skills: ['React'] }, { timezone: 'Mars/Base' }]) assert.throws(() => setSearch(dir, patch), undefined, JSON.stringify(patch));
  assert.equal(readFileSync(join(dir, 'profile/search.json'), 'utf8'), before);
});

test('a snapshot needs answers, a confirmed role and a confirmed skill, and holds only confirmed skills', () => {
  const dir = withResume();
  const { run_dir } = runDataCommand('init', dir, { now: NOW, timeZone: 'UTC' });
  assert.throws(() => writeSnapshot(dir, run_dir, NOW), /not ready/);
  setSearch(dir, SEARCH);
  assert.throws(() => writeSnapshot(dir, run_dir, NOW), /confirmed role/);
  confirm(dir, ['role-1', 'sk-1'], NOW);
  writeSnapshot(dir, run_dir, NOW);
  const snapshot = JSON.parse(readFileSync(join(run_dir, 'profile.snapshot.json'), 'utf8'));
  assert.deepEqual(snapshot.skills, ['Vue 3', 'Vue', 'Vue.js']);
  assert.equal(snapshot.experience_years, 3);
  assert.deepEqual(runPipeline('plan', run_dir, { now: NOW }).plan.sources, ['hh:first', 'discovery:discovery']);
});

test('contacts stay out of the status and the snapshot', () => {
  const dir = withResume();
  setContacts(dir, { name: { ru: 'Иван Тестов', en: 'Ivan Testov' }, email: 'ivan@example.com' });
  setSearch(dir, SEARCH);
  confirm(dir, ['role-1', 'sk-1'], NOW);
  const { run_dir } = runDataCommand('init', dir, { now: NOW, timeZone: 'UTC' });
  writeSnapshot(dir, run_dir, NOW);
  for (const text of [JSON.stringify(profileStatus(dir)), readFileSync(join(run_dir, 'profile.snapshot.json'), 'utf8')]) assert.doesNotMatch(text, /example\.com|Тестов/);
  assert.throws(() => setContacts(dir, { passport: '1' }), /passport/);
});

test('doctor follows the profile: warns while it is unfinished, fails when the file is damaged', () => {
  const dir = withResume();
  const check = () => diagnose(dir).checks.find(c => c.name === 'profile');
  assert.equal(check().status, 'warn');
  setSearch(dir, SEARCH);
  confirm(dir, ['role-1', 'sk-1'], NOW);
  assert.equal(check().status, 'ok');
  writeFileSync(join(dir, 'profile/facts.json'), '{}');
  assert.equal(check().status, 'fail');
});

test('CLI: reads JSON from stdin, exit 1 on usage, exit 2 on invalid input', () => {
  const dir = newDir();
  const run = (args, input) => spawnSync(process.execPath, [CLI, dir, ...args], { encoding: 'utf8', input });
  assert.equal(run([]).status, 1);
  assert.equal(run(['dance']).status, 1);
  assert.equal(run(['set'], '{"salary_flor":1}').status, 2);
  const out = run(['set'], '{"experience_level":"mid"}');
  assert.equal(out.status, 0, out.stderr);
  assert.ok(existsSync(join(dir, 'profile/search.json')));
  assert.equal(run(['confirm', 'f-1']).status, 2);
  assert.equal(JSON.parse(run(['status']).stdout).settings.answered, 1);
});
