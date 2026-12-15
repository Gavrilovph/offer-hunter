import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyRegistry, importDraft, confirmItems, rejectItems, updateItem, statusOf, usable, openQuestions, experienceYears, confirmedSkillNames } from '../scripts/facts.js';
import { RESUME_DRAFT } from './fixtures/resume-draft.js';

const NOW = new Date('2026-12-15T12:00:00Z');
const HASH = 'a'.repeat(64);
const other = { file: 'other.pdf', kind: 'resume', sha256: 'b'.repeat(64) };
const loaded = (draft = RESUME_DRAFT) => importDraft(emptyRegistry(), draft, { now: NOW }).registry;
const find = (r, id) => Object.values(r).flat().find(x => x?.id === id);

test('imported items get ids, keep their source and cannot be used before confirmation', () => {
  const r = loaded();
  assert.deepEqual(r.roles.map(x => x.id), ['role-1', 'role-2']);
  assert.equal(r.facts[0].role_id, 'role-1');
  assert.deepEqual(r.facts[0].source_ids, ['src-1']);
  for (const list of [r.roles, r.facts, r.skills]) assert.ok(list.every(x => statusOf(x) === 'proposed'));
  assert.deepEqual([usable(r, 'roles'), usable(r, 'facts'), confirmedSkillNames(r)], [[], [], []]);
  assert.equal(experienceYears(r, NOW), null);
});

test('language versions of one resume give one item with both sources; interview items are marked as such', () => {
  const both = loaded({ ...RESUME_DRAFT, sources: [...RESUME_DRAFT.sources, other] });
  assert.deepEqual(both.facts[0].source_ids, ['src-1', 'src-2']);
  const { registry } = importDraft(both, { skills: [{ name: 'Pinia', aliases: [], level: null }] }, { now: NOW });
  assert.deepEqual(registry.skills.at(-1).source_ids, ['interview']);
});

test('a fact is usable only together with its role', () => {
  let r = confirmItems(loaded(), ['f-1'], NOW);
  assert.deepEqual(usable(r, 'facts'), []);
  r = confirmItems(r, ['role-1'], NOW);
  assert.deepEqual(usable(r, 'facts').map(f => f.id), ['f-1']);
  r = rejectItems(r, ['role-1'], NOW);
  assert.deepEqual(usable(r, 'facts'), []);
});

test('any change to a confirmed item withdraws the confirmation, also a manual edit of the file', () => {
  let r = confirmItems(loaded(), ['role-1', 'f-1'], NOW);
  const edited = structuredClone(r);
  edited.facts[0].text.ru = 'Ускорил сборку на 90%';
  assert.equal(statusOf(edited.facts[0]), 'changed');
  assert.deepEqual(usable(edited, 'facts'), []);

  r = updateItem(r, 'f-1', { text: { ru: 'Ускорил сборку примерно на 40%', en: 'Made builds about 40% faster' } });
  assert.equal(statusOf(find(r, 'f-1')), 'changed');
  assert.equal(statusOf(find(confirmItems(r, ['f-1'], NOW), 'f-1')), 'confirmed');
});

test('an update cannot touch ids, sources or the confirmation itself', () => {
  for (const patch of [{ id: 'f-9' }, { confirmed: { at: NOW.toISOString(), hash: HASH } }, { source_ids: ['src-9'] }, { rejected_at: null }, { unknown: 1 }]) {
    assert.throws(() => updateItem(loaded(), 'f-1', patch), undefined, JSON.stringify(patch));
  }
});

test('importing the same resume again adds nothing and keeps confirmations', () => {
  const r = confirmItems(loaded(), ['role-1', 'f-1', 'sk-1'], NOW);
  const again = importDraft(r, RESUME_DRAFT, { now: NOW });
  assert.deepEqual(again.registry, r);
  assert.deepEqual(again.added, []);
});

test('a second source that repeats an item is added to its sources without losing the confirmation', () => {
  const r = confirmItems(loaded(), ['sk-1'], NOW);
  const { registry, added } = importDraft(r, { sources: [other], skills: [{ name: 'vue.js', aliases: [], level: null }] }, { now: NOW });
  assert.deepEqual(added, []);
  assert.deepEqual(registry.skills[0].source_ids, ['src-1', 'src-2']);
  assert.equal(statusOf(registry.skills[0]), 'confirmed');
});

test('conflicting dates or titles of a known role are reported, not merged silently', () => {
  const draft = { sources: [other], roles: [{ ...RESUME_DRAFT.roles[0], title: { ru: 'Старший разработчик', en: 'Senior Developer' } }] };
  const { registry, conflicts } = importDraft(loaded(), draft, { now: NOW });
  assert.equal(registry.roles.length, 2);
  assert.deepEqual(conflicts.map(c => [c.id, c.field]), [['role-1', 'title']]);
  assert.equal(registry.roles[0].title.en, 'Frontend Developer');
});

test('a fact cannot point to an unknown role or skill, and needs text in at least one language', () => {
  const bad = facts => () => loaded({ ...RESUME_DRAFT, facts: [facts] });
  assert.throws(bad({ role_ref: 'nope', text: { ru: 'x', en: null }, skills: [] }), /unknown role "nope"/);
  assert.throws(bad({ role_ref: 'acme', text: { ru: 'x', en: null }, skills: ['React'] }), /unknown skill "React"/);
  assert.throws(bad({ role_ref: 'acme', text: { ru: null, en: null }, skills: [] }), /no text/);
});

test('confirmed skills include every spelling, unconfirmed and rejected ones do not', () => {
  let r = confirmItems(loaded(), ['sk-1'], NOW);
  assert.deepEqual(confirmedSkillNames(r), ['Vue 3', 'Vue', 'Vue.js']);
  r = rejectItems(r, ['sk-1'], NOW);
  assert.deepEqual(confirmedSkillNames(r), []);
});

test('experience counts confirmed relevant months once, even when roles overlap', () => {
  const overlap = { ...RESUME_DRAFT, roles: [...RESUME_DRAFT.roles, { ref: 'side', employer: 'Side', title: { ru: 'Верстальщик', en: null }, start: '2024-01', end: '2024-12', relevant: true }] };
  const r = confirmItems(loaded(overlap), ['role-1', 'role-2', 'role-3'], NOW);
  assert.equal(experienceYears(r, NOW), 3);
});

test('a question stays open until everything it is about is settled', () => {
  const r = loaded();
  assert.deepEqual(openQuestions(r).map(q => q.about), [['sk-2']]);
  assert.deepEqual(openQuestions(confirmItems(r, ['sk-2'], NOW)), []);
  assert.deepEqual(openQuestions(rejectItems(r, ['sk-2'], NOW)), []);
});

test('unknown ids stop the whole command', () => {
  assert.throws(() => confirmItems(loaded(), ['f-1', 'f-99'], NOW), /f-99/);
  assert.throws(() => confirmItems(loaded(), ['no-1'], NOW), /no-1/);
});
