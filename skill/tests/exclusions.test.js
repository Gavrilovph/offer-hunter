import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../scripts/filter.js';

const PROFILE = { schema_version: 1, user_blockers_global: ['казино', 'gambling'], employer_exclusions: ['Acme'] };
const check = (description, company = null) => evaluate(
  { id: 'x', opportunity_id: 'src:hh:1', title: 'Frontend-разработчик', company, description, source_id: 'hh', source_kind: 'platform', work_format: 'remote', published_at: '2026-12-14T00:00:00Z', requirements: {} },
  PROFILE, new Date('2026-12-15T12:00:00Z'),
).criteria.find(c => c.criterion === 'global_blockers').result;

test('an excluded industry is hidden, a direct denial is only checked', () => {
  assert.equal(check('Онлайн-казино ищет разработчика.'), 'block');
  for (const text of ['Мы не казино, делаем финтех.', 'Продукт: не-gambling, no gambling.', 'Без казино.']) assert.equal(check(text), 'review', text);
  assert.equal(check('Мы не казино. Раньше делали казино.'), 'block', 'another plain mention still counts');
  assert.equal(check('Не важно, что вы делали раньше: казино растёт.'), 'block', 'the denial must stand right before the word');
});

test('an excluded employer is hidden with or without a legal form', () => {
  for (const company of ['Acme', 'ООО Acme', 'ACME LLC']) assert.equal(check('Требования: Vue.', company), 'block', company);
  assert.equal(check('Требования: Vue.', 'Acme Games'), 'pass');
});
