import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../scripts/filter.js';

const PROFILE = { schema_version: 1, work_format: ['remote', 'hybrid', 'office'], office_locations: ['Ереван', 'Yerevan'] };
const check = (over, profile = PROFILE) => evaluate(
  { id: 'x', opportunity_id: 'src:hh:1', title: 'Frontend-разработчик', description: 'Требования: Vue.', location: null, source_id: 'hh', source_kind: 'platform', work_format: 'office', published_at: '2026-12-14T00:00:00Z', requirements: {}, snapshots: [], ...over },
  profile, new Date('2026-12-15T12:00:00Z'),
).criteria.find(c => c.criterion === 'work_format');

test('office and hybrid are accepted only in the chosen cities', () => {
  assert.equal(check({ location: 'Ереван' }).result, 'pass');
  assert.equal(check({ work_format: 'hybrid', location: 'Yerevan, Armenia' }).result, 'pass');
  const moscow = check({ location: 'Москва' });
  assert.deepEqual([moscow.result, moscow.reason_code], ['block', 'office-elsewhere:Москва']);
});

test('an office city that is not stated needs a look; the description can name it', () => {
  assert.deepEqual([check({}).result, check({}).reason_code], ['review', 'office-location-unknown']);
  assert.equal(check({ description: 'Офис в центре Еревана.' , location: null }).result, 'review', 'an inflected name is not proof');
  assert.equal(check({ description: 'Office: Yerevan.' }).result, 'pass');
});

test('remote vacancies ignore the city, and without chosen cities nothing changes', () => {
  assert.equal(check({ work_format: 'remote', location: 'Москва', description: 'Удалённо.' }).result, 'pass');
  const { office_locations, ...profile } = PROFILE;
  assert.equal(check({ location: 'Москва' }, profile).result, 'pass');
});
