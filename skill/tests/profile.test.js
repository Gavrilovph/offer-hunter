import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProfile } from '../scripts/profile.js';

test('legacy fields are merged into current ones with warnings', () => {
  const { profile, warnings } = normalizeProfile({ exclude_tech: 'SAP, Bitrix', exclude_roles: ['QA'], exclude_employers: 'Acme', user_blockers: '1С' });
  assert.deepEqual(profile.user_blockers_tech, ['SAP', 'Bitrix']);
  assert.deepEqual(profile.role_exclusions, ['QA']);
  assert.deepEqual(profile.employer_exclusions, ['Acme']);
  assert.deepEqual(profile.user_blockers_global, ['1С']);
  assert.equal(profile.exclude_tech, undefined);
  assert.equal(warnings.filter(w => w.startsWith('legacy')).length, 4);
});

test('coercions: work_format string, geo_inclusions "any", booleans, currency, english', () => {
  const { profile } = normalizeProfile({ work_format: 'Remote / Hybrid', geo_inclusions: 'any', show_no_salary: 'нет', salary_currency: 'rur', english_level: 'b2' });
  assert.deepEqual(profile.work_format, ['remote', 'hybrid']);
  assert.deepEqual(profile.geo_inclusions, []);
  assert.equal(profile.show_no_salary, false);
  assert.equal(profile.salary_currency, 'RUB');
  assert.equal(profile.english_level, 'B2');
});

test('core_stack accepts a comma list', () => {
  assert.deepEqual(normalizeProfile({ core_stack: 'Vue, Nuxt' }).profile.core_stack, ['Vue', 'Nuxt']);
});

test('blocker in both global and tech lists produces a warning', () => {
  const { warnings } = normalizeProfile({ user_blockers_global: ['SAP'], user_blockers_tech: ['sap'] });
  assert.ok(warnings.some(w => w.includes('act as global')));
});

test('invalid english level is rejected by schema', () => {
  assert.throws(() => normalizeProfile({ english_level: 'expert' }), /english_level/);
});

test('invalid search settings fail before collection', () => {
  for (const input of [{ batch_size: 0 }, { daily_overlap_days: -1 }, { threads_queries: 'x' }, { timezone: 'Wrong/Zone' }]) {
    assert.throws(() => normalizeProfile(input));
  }
});
