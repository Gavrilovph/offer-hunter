import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessFreshness, assessPendingItem } from '../scripts/freshness.js';
import { normalizeVacancy } from '../scripts/normalize.js';

const NOW = new Date('2026-12-10T08:00:00Z');
const daysAgo = n => new Date(NOW.getTime() - n * 86400000).toISOString();
const PROFILE = { max_vacancy_age_days: 45 };
const vac = (o = {}) => normalizeVacancy({ platform: 'hh.ru', id: 'hh_1', title: 'Системный аналитик', url: 'https://hh.ru/vacancy/1', discovered_at: NOW.toISOString(), ...o }, { now: NOW });
const fresh = (o, p = PROFILE) => assessFreshness(vac(o), p, NOW);

test('T-60 5 days old is fresh', () => {
  assert.equal(fresh({ published_at: daysAgo(5) }).age_status, 'fresh');
});

test('T-61 60 days old is stale', () => {
  assert.equal(fresh({ published_at: daysAgo(60) }).age_status, 'stale');
});

test('T-62 / T-67 only discovered_at gives unknown age', () => {
  const r = fresh({ discovered_at: daysAgo(2) });
  assert.equal(r.age_status, 'unknown');
  assert.equal(r.age_basis, null);
});

test('T-63 re-discovery does not freshen an old vacancy', () => {
  const r = fresh({ published_at: daysAgo(60), discovered_at: daysAgo(2) });
  assert.equal(r.age_status, 'stale');
  assert.equal(r.age_basis, 'published_at');
});

test('T-64 updated_at never overrides published_at', () => {
  const r = fresh({ published_at: daysAgo(50), updated_at: daysAgo(5) });
  assert.equal(r.age_status, 'stale');
  assert.equal(r.age_basis, 'published_at');
});

test('T-65 unavailable page is "unavailable", not closed and not stale', () => {
  const r = fresh({ published_at: daysAgo(10), page_available: false });
  assert.equal(r.availability_status, 'unavailable');
  assert.equal(r.age_status, 'fresh');
});

test('T-66 explicit closure is closed', () => {
  assert.equal(fresh({ published_at: daysAgo(10), closed: true }).availability_status, 'closed');
});

test('R-T1 future published_at is invalid, not fresh', () => {
  assert.equal(fresh({ published_at: daysAgo(-1) }).age_status, 'invalid');
});

test('R-T2 only verified_at today gives unknown age', () => {
  assert.equal(fresh({ verified_at: NOW.toISOString() }).age_status, 'unknown');
});

test('R-T3 Telegram threshold applies (10 days, TG 7, platforms 30)', () => {
  const v = vac({ platform: 'telegram', id: null, url: null, tg_message_link: 'https://t.me/jobs_ch/55', posted_date: daysAgo(10) });
  const r = assessFreshness(v, { max_vacancy_age_days: 30, telegram_vacancy_max_age_days: 7 }, NOW);
  assert.equal(r.threshold_days, 7);
  assert.equal(r.age_status, 'stale');
});

test('R-T4 temporary unavailability of a 1-day-old vacancy keeps it fresh', () => {
  const r = fresh({ published_at: daysAgo(1), page_available: false });
  assert.equal(r.age_status, 'fresh');
  assert.equal(r.availability_status, 'unavailable');
});

test('R-T5 legacy posted_date maps to published_at on platforms', () => {
  const r = fresh({ posted_date: daysAgo(50) });
  assert.equal(r.age_basis, 'published_at');
  assert.equal(r.age_status, 'stale');
});

test('boundary: exactly threshold days is fresh, one more is stale', () => {
  assert.equal(fresh({ published_at: daysAgo(45) }).age_status, 'fresh');
  assert.equal(fresh({ published_at: daysAgo(46) }).age_status, 'stale');
});

test('unparseable publication date is invalid', () => {
  assert.equal(fresh({ posted_date: 'вчера' }).age_status, 'invalid');
});

test('repost: old repost date proves stale, recent repost date stays unknown', () => {
  const base = { platform: 'telegram', id: null, url: null, tg_message_link: 'https://t.me/jobs_ch/9', is_repost: true };
  assert.equal(assessFreshness(vac({ ...base, posted_date: daysAgo(40) }), { telegram_vacancy_max_age_days: 30 }, NOW).age_status, 'stale');
  const recent = assessFreshness(vac({ ...base, posted_date: daysAgo(3) }), { telegram_vacancy_max_age_days: 30 }, NOW);
  assert.equal(recent.age_status, 'unknown');
  assert.equal(recent.age_basis, 'source_posted_at');
});

test('Threads uses its own threshold with a default', () => {
  const v = vac({ platform: 'threads', id: null, url: 'https://www.threads.com/@acc/post/AbC123', posted_date: daysAgo(20) });
  const r = assessFreshness(v, { max_vacancy_age_days: 60 }, NOW);
  assert.equal(r.threshold_days, 30);
  assert.equal(r.age_status, 'fresh');
});

test('pending items: one threshold (default 60), missing/invalid dates are not fresh', () => {
  assert.equal(assessPendingItem({ received_date: daysAgo(50) }, {}, NOW).age_status, 'fresh');
  assert.equal(assessPendingItem({ received_date: daysAgo(61) }, {}, NOW).age_status, 'stale');
  assert.equal(assessPendingItem({}, {}, NOW).age_status, 'unknown');
  assert.equal(assessPendingItem({ received_date: 'n/a' }, {}, NOW).age_status, 'invalid');
  assert.equal(assessPendingItem({ received_date: daysAgo(-3) }, {}, NOW).age_status, 'invalid');
});
