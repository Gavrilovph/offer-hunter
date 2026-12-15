import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVacancy, normalizeBatch, sourceIdOf } from '../scripts/normalize.js';
import { validate, loadSchema } from '../scripts/validate.js';

const NOW = new Date('2026-12-10T06:00:00Z');
const norm = raw => normalizeVacancy(raw, { now: NOW });

test('HH domains share one source id', () => {
  for (const p of ['hh.ru', 'hh.kz', 'rabota.by', 'https://hh.uz/', 'HH']) assert.equal(sourceIdOf(p), 'hh', p);
});

test('HH identity from URL and from legacy ids', () => {
  assert.equal(norm({ platform: 'hh.ru', title: 't', url: 'https://hh.ru/vacancy/123?from=x' }).id, 'hh_123');
  assert.equal(norm({ platform: 'hh.ru', id: 'hh_123', title: 't', url: null }).source_vacancy_id, '123');
  assert.equal(norm({ platform: 'hh.kz', id: '123', title: 't' }).id, 'hh_123');
});

test('Telegram identity is channel + message id; link is mandatory', () => {
  const v = norm({ platform: 'telegram', title: 'Аналитик', tg_message_link: 'https://t.me/Jobs_Channel/4521' });
  assert.equal(v.id, 'telegram_jobs_channel/4521');
  assert.equal(v.source_kind, 'telegram');
  assert.throws(() => norm({ platform: 'telegram', id: 'x', title: 'Аналитик' }), /direct t\.me/);
});

test('Threads identity is the post id', () => {
  assert.equal(norm({ platform: 'threads', title: '', url: 'https://www.threads.com/@acc/post/DAbc_1' }).id, 'threads_DAbc_1');
});

test('seniority is taken from the listing snippet grade token', () => {
  const v = raw => norm({ platform: 'HireHi', source_vacancy_id: '351722', title: 'frontend developer', ...raw });
  assert.equal(v({ description_snippet: 'зп не указана; senior; удалённо' }).requirements.seniority, 'senior');
  assert.equal(v({ description_snippet: 'зп не указана; middle+; удалённо' }).requirements.seniority, 'mid');
  assert.equal(v({ description_snippet: 'Senior engineers mentor the team' }).requirements.seniority, null);
  assert.equal(v({ seniority: 'lead', description_snippet: 'зп не указана; senior' }).requirements.seniority, 'lead');
  assert.equal(v({ description_snippet: 'Ц | ЦУП | LEAD | Vue.js Frontend Developer | Москва, RU | Vue.js | 3d' }).requirements.seniority, 'lead');
  assert.equal(v({ description_snippet: 'ФС | Финтех структура | SENIOR | Frontend Developer | Москва, RU | HTML | 1d' }).requirements.seniority, 'senior');
});

test('record without identity is rejected, not dropped silently', () => {
  const { vacancies, rejected } = normalizeBatch([{ platform: 'somejobs', title: 'x' }, { platform: 'hh.ru', title: 'ok', url: 'https://hh.ru/vacancy/5' }], { now: NOW });
  assert.equal(vacancies.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].error, /no stable identity/);
});

test('posted_date: publication on platforms and original posts, repost date for reposts', () => {
  assert.equal(norm({ platform: 'hh.ru', title: 't', url: 'https://hh.ru/vacancy/1', posted_date: '2026-12-01' }).published_at, '2026-12-01T00:00:00.000Z');
  const repost = norm({ platform: 'telegram', title: 't', tg_message_link: 'https://t.me/ch_x/1', posted_date: '2026-12-01', is_repost: true });
  assert.equal(repost.published_at, null);
  assert.equal(repost.source_posted_at, '2026-12-01T00:00:00.000Z');
});

test('discovered_at is always set and never copied into published_at', () => {
  const v = norm({ platform: 'hh.ru', title: 't', url: 'https://hh.ru/vacancy/1' });
  assert.equal(v.discovered_at, NOW.toISOString());
  assert.equal(v.published_at, null);
});

test('epoch seconds and unparseable dates', () => {
  const v = norm({ platform: 'hh.ru', title: 't', url: 'https://hh.ru/vacancy/1', published_at: 1765000000, updated_at: 'yesterday' });
  assert.equal(v.published_at, new Date(1765000000 * 1000).toISOString());
  assert.equal(v.updated_at, null);
  assert.deepEqual(v.date_issues, [{ field: 'updated_at', value: 'yesterday', issue: 'unparseable' }]);
});

test('salary normalization keeps unknown period/gross as null', () => {
  const v = norm({ platform: 'hh.ru', title: 't', url: 'https://hh.ru/vacancy/1', salary_min: 200000, salary_currency: 'RUR' });
  assert.deepEqual(v.salary, { min: 200000, max: null, currency: 'RUB', period: null, gross: null });
});

test('availability: page_available=false is an error status, not closure', () => {
  const v = norm({ platform: 'hh.ru', title: 't', url: 'https://hh.ru/vacancy/1', page_available: false });
  assert.deepEqual(v.availability, { closed_signal: null, page_status: 'error' });
});

test('normalized output passes the vacancy schema', () => {
  const v = norm({ platform: 'getmatch.ru', id: 'getmatch_77', title: 'Product Analyst', url: 'https://getmatch.ru/vacancies/77', work_format: 'Удалённо' });
  assert.equal(v.work_format, 'remote');
  assert.deepEqual(validate(loadSchema('vacancy'), v), []);
});

test('raw schema violations are reported', () => {
  assert.throws(() => norm({ title: 'no platform' }), /missing required "platform"/);
});
