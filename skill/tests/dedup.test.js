import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dedupVacancies, identityKeys, normCompany, normUrl, similarity, historyFromProfile } from '../scripts/dedup.js';
import { normalizeVacancy } from '../scripts/normalize.js';

const NOW = new Date('2026-12-10T06:00:00Z');
const v = (o = {}) => normalizeVacancy({
  platform: 'hh.ru', title: 'Системный аналитик', company: 'Acme Ltd', location: 'Удалённо',
  posted_date: '2026-11-18T10:00:00Z', ...o,
}, { now: NOW });
const hh = (n, o = {}) => v({ url: `https://hh.ru/vacancy/${n}`, ...o });
const run = (list, history = []) => dedupVacancies(list, history);

test('T-53 same title+company on hh and getmatch without proven identity: kept separately, flagged possible duplicate', () => {
  const a = hh(200, { company: 'Яндекс' });
  const b = v({ platform: 'getmatch', id: 'getmatch_200', url: 'https://getmatch.ru/vacancies/200', company: 'Яндекс', posted_date: '2026-11-18T11:00:00Z' });
  const { opportunities } = run([a, b]);
  assert.equal(opportunities.length, 2);
  for (const o of opportunities) assert.equal(o.possible_duplicates.length, 1);
});

test('T-53b Telegram post linking the hh vacancy is a confirmed merge with all snapshots', () => {
  const a = hh(201, { full_description: 'Полное описание с требованиями' });
  const post = v({ platform: 'telegram', tg_message_link: 'https://t.me/jobs_ch/77', url: 'https://hh.ru/vacancy/201?utm_source=tg', full_description: 'Короткий пост', posted_date: '2026-12-09T09:00:00Z' });
  const { opportunities } = run([post, a]);
  assert.equal(opportunities.length, 1);
  const o = opportunities[0];
  assert.equal(o.dedup_confidence, 'confirmed');
  assert.equal(o.id, 'hh_201', 'platform record with the full description represents the group');
  assert.equal(o.description, 'Полное описание с требованиями');
  assert.equal(o.snapshots.length, 2);
  assert.deepEqual(o.snapshots.map(s => s.description).sort(), ['Короткий пост', 'Полное описание с требованиями']);
  assert.equal(o.published_at, a.published_at, 'representative fields are not rewritten');
  assert.equal(o.published_at_earliest, '2026-11-18T10:00:00.000Z');
  assert.ok(o.seen_in.some(s => s.tg_message_link === 'https://t.me/jobs_ch/77'));
});

test('T-54 tracking params do not change identity', () => {
  const { opportunities } = run([hh(300), hh(300, { url: 'https://hh.ru/vacancy/300?from=recommend&hhtmFrom=main' })]);
  assert.equal(opportunities.length, 1);
});

test('T-55 history match marks seen_before and keeps the vacancy', () => {
  const { opportunities } = run([hh(400, { company: 'Mail.ru' })], [{ id: 'hh_400', url: 'https://hh.ru/vacancy/400' }]);
  assert.equal(opportunities.length, 1);
  assert.equal(opportunities[0].seen_before, true);
  assert.equal(opportunities[0].user_state, 'seen');
});

test('T-56 similar titles at one company with different hh ids stay separate', () => {
  const { opportunities } = run([
    hh(500, { title: 'Системный аналитик (Финтех)', company: 'Тинькофф', location: 'Москва' }),
    hh(501, { title: 'Системный аналитик в команду Финтех', company: 'Тинькофф', location: 'Москва' }),
  ]);
  assert.equal(opportunities.length, 2);
});

test('T-57 same title in different cities: both kept, not flagged', () => {
  const { opportunities } = run([hh(600, { company: 'Сбер', location: 'Москва' }), hh(601, { company: 'Сбер', location: 'Санкт-Петербург' })]);
  assert.equal(opportunities.length, 2);
  for (const o of opportunities) assert.equal(o.possible_duplicates.length, 0);
});

test('T-58 same title at different companies: distinct', () => {
  const { opportunities } = run([hh(700, { company: 'Газпром' }), hh(701, { company: 'Лукойл' })]);
  assert.equal(opportunities.length, 2);
  assert.equal(opportunities[0].possible_duplicates.length, 0);
});

test('T-59 two views of one vacancy (hh + linking Threads post) with different texts: one opportunity, both texts kept', () => {
  const a = hh(800, { company: 'Yandex', full_description: 'Требования: SQL, BPMN' });
  const b = v({ platform: 'threads', url: 'https://hh.ru/vacancy/800', post_url: 'https://www.threads.com/@agg/post/Xy1', company: 'Yandex', full_description: 'Ищем аналитика! Ссылка в посте' });
  const c = hh(802, { title: 'Аналитик данных', company: 'Ozon' });
  const { opportunities, stats } = run([a, b, c]);
  assert.equal(opportunities.length, 2);
  assert.equal(stats.merged_records, 1);
  const merged = opportunities.find(o => o.member_ids.includes('hh_800'));
  assert.equal(merged.snapshots.length, 2);
});

// Audit P0-02 regressions.
test('R-D1 same company/title/date, different hh ids and cities: both records kept', () => {
  const { opportunities } = run([hh(1, { location: 'Москва', full_description: 'A' }), hh(2, { location: 'Казань', full_description: 'B' })]);
  assert.equal(opportunities.length, 2);
  assert.deepEqual(opportunities.map(o => o.description).sort(), ['A', 'B']);
});

test('R-D2 same company/title/date/city, different hh ids: not merged and not flagged', () => {
  const { opportunities } = run([hh(1), hh(2)]);
  assert.equal(opportunities.length, 2);
  assert.equal(opportunities[0].possible_duplicates.length, 0, 'same platform, different ids contradict');
});

test('R-D3 meaningful query id is kept in URL normalization', () => {
  assert.notEqual(normUrl('https://example.com/jobs?id=1'), normUrl('https://example.com/jobs?id=2'));
  assert.equal(normUrl('https://www.Example.com/Jobs/A?utm_source=x&id=1&gclid=2'), 'example.com/Jobs/A?id=1');
  const a = v({ platform: 'careers', id: 'careers_1', url: 'https://example.com/jobs?id=1', canonical_url_verified: true, company: 'A' });
  const b = v({ platform: 'careers', id: 'careers_2', url: 'https://example.com/jobs?id=2', canonical_url_verified: true, company: 'B' });
  assert.equal(run([a, b]).opportunities.length, 2);
});

test('R-D4 5000 USD vs 5000 RUB is not a salary match', () => {
  const a = hh(1, { salary_min: 5000, salary_currency: 'USD', salary_period: 'month' });
  const b = v({ platform: 'getmatch', id: 'getmatch_9', salary_min: 5000, salary_currency: 'RUB', salary_period: 'month' });
  assert.ok(!similarity(a, b).signals.includes('salary-match'));
});

test('R-D5 Unicode legal forms are stripped', () => {
  assert.equal(normCompany('ООО Ромашка'), 'ромашка');
  assert.equal(normCompany('«Ромашка», ООО'), 'ромашка');
  assert.equal(normCompany('Acme Ltd.'), 'acme');
  assert.equal(normCompany('Аода'), 'аода', 'legal form inside a word is not stripped');
});

test('R-D6 legacy history id 123 on hh matches hh_123; other platforms do not collide', () => {
  const { opportunities } = run([hh(123), v({ platform: 'habr', id: 'habr_123', url: 'https://career.habr.com/vacancies/123' })], historyFromProfile({ applied_ids: [123] }));
  const byId = Object.fromEntries(opportunities.map(o => [o.id, o]));
  assert.equal(byId.hh_123.user_state, 'applied');
  assert.equal(byId.habr_123.seen_before, false);
});

// Properties.
test('input order does not change the result', () => {
  const list = [
    hh(201, { full_description: 'full' }),
    v({ platform: 'telegram', tg_message_link: 'https://t.me/a_ch/1', url: 'https://hh.ru/vacancy/201' }),
    v({ platform: 'telegram', tg_message_link: 'https://t.me/b_ch/2', url: 'https://hh.ru/vacancy/201' }),
    hh(5, { company: 'Other' }),
  ];
  const ref = run(list);
  for (const perm of [[3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1]]) assert.deepEqual(run(perm.map(i => list[i])), ref);
  assert.equal(ref.opportunities.length, 2, 'two TG reposts of one hh vacancy merge with it');
});

test('idempotent: dedup of all snapshots gives the same opportunities', () => {
  const list = [hh(1, { full_description: 'x' }), v({ platform: 'telegram', tg_message_link: 'https://t.me/c_ch/3', url: 'https://hh.ru/vacancy/1' }), hh(2, { company: 'B' })];
  const once = run(list);
  const twice = run(once.opportunities.flatMap(o => o.snapshots));
  assert.deepEqual(twice.opportunities, once.opportunities);
});

test('exact duplicate record collapses; differing copies are kept as snapshots', () => {
  const a = hh(7);
  const { opportunities } = run([a, structuredClone(a), hh(7, { full_description: 'updated text' })]);
  assert.equal(opportunities.length, 1);
  assert.equal(opportunities[0].snapshots.length, 2);
});

test('verified URL shared by two different ids of one platform is not merged (blocked, reported)', () => {
  const a = v({ platform: 'careers', id: 'careers_1', url: 'https://jobs.example.com/x', canonical_url_verified: true });
  const b = v({ platform: 'careers', id: 'careers_2', url: 'https://jobs.example.com/x', canonical_url_verified: true });
  const { opportunities, stats } = run([a, b]);
  assert.equal(opportunities.length, 2);
  assert.equal(stats.blocked_merges.length, 1);
});

test('ATS requisition id proves identity across platforms; conflicts are recorded', () => {
  const a = hh(10, { company: 'Acme', ats_requisition_id: 'REQ-1', location: 'Remote' });
  const b = v({ platform: 'linkedin', id: 'linkedin_55', company: 'ACME Inc', ats_requisition_id: 'req-1', location: 'Berlin' });
  const { opportunities } = run([a, b]);
  assert.equal(opportunities.length, 1);
  assert.ok(opportunities[0].conflicts.some(c => c.field === 'location'));
});

test('history: dismissed via legacy manual_reviewed, fuzzy history is only a possible match', () => {
  const profile = { manual_reviewed: ['hh_31'], history: [{ source_id: 'getmatch', source_vacancy_id: '99', company: 'Acme Ltd', title: 'Системный аналитик', state: 'applied' }] };
  const { opportunities } = run([hh(31), hh(32)], historyFromProfile(profile));
  const byId = Object.fromEntries(opportunities.map(o => [o.id, o]));
  assert.equal(byId.hh_31.user_state, 'dismissed');
  assert.equal(byId.hh_32.seen_before, false);
  assert.equal(byId.hh_32.history_possible_matches.length, 1);
});

// ---------- Telegram / Threads reposts ----------

const REPLIKA = 'Replika is a popular service (a virtual AI companion and chatbot) developed by the American technology company Luka, Inc.\nRemote work (CET hours). Flexible job schedule.\nJob description on LinkedIn.';
const tg = (link, description, o = {}) => v({ platform: 'telegram', tg_message_link: link, title: 'Frontend Engineer, Web Funnels', company: null, full_description: description, posted_date: '2026-12-09T16:32:01Z', ...o });

test('near-identical posts without a proven origin remain visible as candidates', () => {
  const { opportunities } = run([
    tg('https://t.me/forfrontend/7510', `Frontend Engineer, Web Funnels\n${REPLIKA} [https://www.linkedin.com/jobs/view/4481641172/]`),
    tg('https://t.me/frontend_remote/28866', `💼 Frontend Engineer, Web Funnels\n\n📝 Job Details:\nFrontend Engineer, Web Funnels\n${REPLIKA}\n\n👉 APPLY via Telegram`, { posted_date: '2026-12-09T16:41:39Z' }),
    tg('https://t.me/frontend_remote/28867', `💼 Frontend Engineer, Web Funnels\n\n📝 Job Details:\nFrontend Engineer, Web Funnels\n${REPLIKA}\n\n👉 APPLY via Telegram`, { posted_date: '2026-12-09T16:41:45Z' }),
  ]);
  assert.equal(opportunities.length, 3);
  for (const o of opportunities) {
    assert.equal(o.dedup_confidence, null);
    assert.equal(o.possible_duplicates.length, 2);
  }
});

test('one post copied by another channel is one vacancy; another link, employer or a short text is not proof', () => {
  const text = `Frontend Vue-разработчик\nв Acme — онлайн-платформа по продаже одежды, работающая в нескольких странах.\nУдалённая работа. Описание вакансии.`;
  const post = (channel, o = {}, link = 'https://jobs.example.org/vue--1946') => v({ platform: 'telegram', tg_message_link: `https://t.me/${channel}`, title: 'Frontend Vue-разработчик', company: 'Acme',
    full_description: `${text}\n\nСсылка в сообщении: ${link}`, posted_date: '2026-12-09T16:32:01Z', ...o });
  const first = post('one/1'), copy = post('two/2', { posted_date: '2026-12-12T10:00:00Z' });
  const { opportunities } = run([copy, first]);
  assert.equal(opportunities.length, 1);
  assert.equal(opportunities[0].member_ids.length, 2, 'both posts stay visible as places where it was found');
  for (const other of [post('two/2', {}, 'https://jobs.example.org/vue--1947'), post('two/2', { company: 'Globex' }), post('two/2', { title: 'Vue-разработчик' })]) assert.equal(run([first, other]).opportunities.length, 2);
  const short = id => post(id, { full_description: 'Ищем фронтенд-разработчика, пишите в личку.' });
  assert.equal(run([short('one/1'), short('two/2')]).opportunities.length, 2);
  const history = [{ identity_keys: identityKeys(first), state: 'applied' }];
  assert.equal(run([copy], history).opportunities[0].user_state, 'applied', 'an application to one copy covers the other');
});

test('digest posts with the same title but different content stay separate', () => {
  const digest = list => `Дайджест remote front-end вакансий\n${list}`;
  const { opportunities } = run([
    tg('https://t.me/findmyremote_frontend/1042', digest('Vue developer в Acme, React engineer в Globex, Angular lead в Initech'), { title: 'Дайджест remote front-end вакансий' }),
    tg('https://t.me/findmyremote_frontend/1044', digest('Svelte разработчик в Umbrella, Next.js инженер в Hooli, Nuxt мидл в Stark'), { title: 'Дайджест remote front-end вакансий' }),
  ]);
  assert.equal(opportunities.length, 2);
});

test('reposts linking different LinkedIn vacancies are not merged', () => {
  const { opportunities } = run([
    tg('https://t.me/forfrontend/7510', `${REPLIKA} https://www.linkedin.com/jobs/view/4481641172/`),
    tg('https://t.me/frontend_remote/28866', `${REPLIKA} https://www.linkedin.com/jobs/view/4481649999/`),
  ]);
  assert.equal(opportunities.length, 2);
});

test('verified origin connects mirror with board, preserving path case', () => {
  const url = 'https://example.org/jobs/AB';
  const board = v({ platform: 'example', id: '42', url });
  const mirror = v({ platform: 'mirror', id: '1', url: 'https://mirror.test/1', origin: { url, page_status: 'ok' } });
  assert.equal(run([mirror, board]).opportunities.length, 1);
  assert.equal(run([mirror, { ...board, url: url.toLowerCase() }]).opportunities.length, 2);
  assert.equal(run([board, { ...mirror, origin: { ...mirror.origin, page_status: 'unchecked' } }]).opportunities.length, 2);
});

test('repeated post comparisons keep the seven-day boundary and do not carry features across runs', () => {
  const post = (id, day) => v({ platform: 'telegram', company: null, tg_message_link: 'https://t.me/jobs/' + id,
    published_at: '2026-12-' + day + 'T00:00:00Z', full_description: 'Analyst for an international API platform.' });
  const cards = [post(1, '01'), post(2, '08'), post(3, '09')];
  const result = run(cards);
  assert.equal(result.stats.possible_duplicate_pairs, 2);
  assert.equal(result.opportunities.length, 3);
  assert.deepEqual(run([...cards].reverse()), result);
  cards[1].description = 'An entirely different vacancy in a sports club.';
  assert.equal(run(cards).stats.possible_duplicate_pairs, 0);
});

test('a Telegram post that links to a LinkedIn vacancy is the same vacancy', () => {
  const page = v({ platform: 'linkedin', url: 'https://www.linkedin.com/jobs/view/4481641172/' });
  const post = v({ platform: 'telegram', tg_message_link: 'https://t.me/jobs/9', url: 'https://www.linkedin.com/jobs/view/frontend-engineer-at-acme-4481641172?trk=x' });
  const { opportunities } = run([page, post]);
  assert.equal(opportunities.length, 1);
  assert.ok(opportunities[0].identity_keys.includes('src:linkedin:4481641172'));
});
