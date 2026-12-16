import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupQueries, runWalks, titleMatcher } from '../collectors/common.js';
import * as habr from '../collectors/habr.js';
import * as hh from '../collectors/hh.js';
import * as himalayas from '../collectors/himalayas.js';
import { htmlToText } from '../collectors/html.js';
import { createClient, RULES, SourceStopped } from '../collectors/http.js';
import * as telegram from '../collectors/telegram.js';
import { normalizeBatch } from '../scripts/normalize.js';
import { loadSchema, validate } from '../scripts/validate.js';
import * as page from './fixtures/pages.js';

const NOW = new Date('2026-12-15T12:00:00Z');
const SINCE = '2026-11-15T12:00:00.000Z';
const PROFILE = { job_title: 'Frontend-разработчик', keywords: ['frontend', 'фронтенд', 'vue'], core_stack: ['Vue', 'Nuxt'], work_format: ['remote', 'hybrid', 'office'], office_locations: ['Ереван', 'Yerevan'], work_permit_countries: ['AM'] };
const queries = (...keys) => keys.map(key => ({ key, since: SINCE, mode: 'first', watermark: null }));
const PLANNED = queries('Frontend-разработчик', 'frontend', 'фронтенд', 'vue', 'Vue.js Developer');

// `reply(url)` returns a body, or { status }.
function context(source, reply, over = {}) {
  const urls = [];
  const fetch = async url => {
    urls.push(new URL(url));
    const r = reply(new URL(url), urls.length);
    return typeof r === 'string' ? new Response(r) : new Response('', r);
  };
  return { urls, client: createClient(source, { fetch, sleep: async () => {}, random: () => 0 }), profile: { ...PROFILE, ...over }, now: NOW, rules: RULES };
}
function assertRecords(records) {
  const schema = loadSchema('raw-vacancy');
  for (const r of records) assert.deepEqual(validate(schema, r, schema), [], r.title);
  const { vacancies, rejected } = normalizeBatch(records, { now: NOW });
  assert.deepEqual(rejected, []);
  return vacancies;
}

test('one request covers the planned queries whose words it contains', () => {
  assert.deepEqual(groupQueries(PLANNED).map(g => [g.term, g.queries.map(q => q.key)]), [
    ['frontend', ['frontend', 'Frontend-разработчик']], ['фронтенд', ['фронтенд']], ['vue', ['vue', 'Vue.js Developer']],
  ]);
});

test('titles match by the start of a word and by usual spellings', () => {
  const suits = titleMatcher(PLANNED);
  for (const t of ['Фронтендер', 'Front-end developer', 'VueJS Developer', 'Стажёр-фронтенд разработчик', 'Fullstack (PHP + Vue)']) assert.ok(suits(t), t);
  for (const t of ['Системный аналитик', 'Backend-разработчик', 'Presales Engineer', 'Revue Editor']) assert.ok(!suits(t), t);
});

test('page text keeps paragraphs and lists and drops scripts', () => {
  assert.equal(htmlToText('<p>О&nbsp;нас</p><script>steal()</script><ul><li>Vue&#32;3</li>\n<li><p>Опыт &laquo;от 2 лет&raquo;</p></li></ul><br>x &lt;b&gt;'), 'О нас\n- Vue 3\n- Опыт «от 2 лет»\n\nx <b>');
});

test('coverage: what was read is kept, and only a full walk counts as checked', async () => {
  const item = (id, old = false) => ({ record: { source_vacancy_id: id }, mark: id, old });
  const walk = read => ({ queries: queries('a'), read });
  const full = await runWalks([walk(async p => ({ items: [item('v' + p)], more: p < 2 }))], 5);
  assert.deepEqual([full.pages, full.vacancies.length, full.queries[0].status, full.queries[0].watermark], [3, 3, 'checked', 'v2']);
  const limited = await runWalks([walk(async p => ({ items: [item('v' + p)], more: true }))], 2);
  assert.deepEqual([limited.vacancies.length, limited.queries[0].status], [2, 'partial']);
  const window = await runWalks([walk(async () => ({ items: [item('new'), item('old', true)], more: true }))], 5);
  assert.deepEqual([window.pages, window.vacancies.length, window.queries[0].status], [1, 1, 'checked']);
  const unordered = await runWalks([{ ...walk(async p => ({ items: [item('old', true), item('v' + p)].reverse(), more: p < 1 })), ordered: false }], 5);
  assert.equal(unordered.pages, 2);
  const stopped = await runWalks([
    walk(async p => { if (p) throw new SourceStopped('нет доступа'); return { items: [item('v')], more: true }; }),
    { queries: queries('b'), read: async () => assert.fail('a stopped source must not be read') },
  ], 5);
  assert.deepEqual(stopped.queries.map(q => [q.key, q.status]), [['a', 'partial'], ['b', 'unavailable']]);
  assert.equal(stopped.vacancies.length, 1);
});

test('hh.ru: remote anywhere and the named city only, by title, newest first', async () => {
  const ctx = context('hh', url => page.hhSearch(url.searchParams.get('area') ? [] : [page.hhCard(1), page.hhCard(2, { workFormats: [{ workFormatsElement: ['ON_SITE', 'REMOTE'] }], compensation: { noCompensation: {} }, workExperience: 'between3And6' })]));
  const result = await hh.search({ queries: PLANNED }, ctx);
  const [remote, office] = ctx.urls.map(u => u.searchParams);
  assert.equal(ctx.urls.length, 2);
  assert.equal(remote.get('text'), 'NAME:(frontend OR "front-end" OR "front end" OR фронтенд OR "фронт-енд" OR фронтэнд OR vue)');
  assert.deepEqual([remote.getAll('work_format'), remote.get('area'), remote.get('order_by'), remote.get('search_period')], [['REMOTE'], null, 'publication_time', '30']);
  assert.deepEqual([office.getAll('work_format'), office.get('area')], [['HYBRID', 'ON_SITE'], '13']);
  assert.ok(result.queries.every(q => q.status === 'checked') && result.queries.length === PLANNED.length);
  const [a, b] = assertRecords(result.vacancies);
  assert.deepEqual([a.id, a.work_format, a.salary, a.requirements.experience_years_min, a.response_route], ['hh_1', 'remote', { min: 150000, max: 200000, currency: 'RUB', period: 'month', gross: false }, 1, 'page']);
  assert.deepEqual([b.work_format, b.salary, b.requirements.experience_years_min], ['remote', null, 3]);
});

const PLACES = { Москва: [['1', 'Москва'], ['2095', 'Троицк (Москва)']], Moscow: [['1', 'Moscow'], ['2019', 'Moscow Oblast']], Киров: [['49', 'Киров (Кировская область)'], ['1866', 'Киров (Калужская область)'], ['122', 'Кировоград']], 'Киров (Кировская область)': [['49', 'Киров (Кировская область)']] };
const hhWithPlaces = url => (url.pathname === '/suggests/areas'
  ? JSON.stringify({ items: (PLACES[url.searchParams.get('text')] || []).map(([id, text]) => ({ id, text })) }) : page.hhSearch([page.hhCard(1)]));
const officeSearch = async office_locations => {
  const ctx = context('hh', hhWithPlaces, { work_format: ['hybrid'], office_locations });
  const result = await hh.search({ queries: queries('vue') }, ctx);
  return { result, areas: ctx.urls.filter(u => u.pathname === '/search/vacancy').map(u => u.searchParams.get('area')) };
};

test('hh.ru: a city is found by its name, whatever spelling the settings have', async () => {
  const moscow = await officeSearch(['Москва', 'Moscow', 'МСК']);
  assert.deepEqual(moscow.areas, ['1'], 'two spellings are one search');
  assert.equal(moscow.result.queries[0].status, 'checked');
  assert.deepEqual(moscow.result.notes, ['на hh.ru нет города «МСК»']);
  const unclear = await officeSearch(['Киров']);
  assert.deepEqual([unclear.areas, unclear.result.queries[0].status], [[], 'unavailable'], 'a town is never guessed');
  assert.match(unclear.result.queries[0].reason, /Кировская область.*Калужская область/);
  const exact = await officeSearch(['Киров', 'Киров (Кировская область)']);
  assert.deepEqual([exact.areas, exact.result.notes], [['49'], []]);
});

test('hh.ru: an office city without a known region is reported, not skipped silently', async () => {
  const ctx = context('hh', hhWithPlaces, { office_locations: ['Гюмри'] });
  const result = await hh.search({ queries: queries('vue') }, ctx);
  assert.equal(result.vacancies.length, 1);
  assert.deepEqual([result.queries[0].status, /Гюмри/.test(result.queries[0].reason)], ['partial', true]);
});

test('hh.ru: the full text comes with the key skills, and only the page flag marks an archived vacancy', async () => {
  const text = '<p>Ищем <strong>Vue</strong> разработчика</p>';
  assert.deepEqual(hh.parseVacancy(page.hhVacancy(text, { skills: ['Vue.js', 'Git'] })), { page_status: 'ok', text: 'Ищем Vue разработчика\n\nКлючевые навыки: Vue.js, Git', response_route: 'page' });
  assert.equal(hh.parseVacancy(page.hhVacancy(text, { archived: true })).closed, true);
  assert.equal(hh.parseVacancy('<html></html>'), null);
  assert.deepEqual(await hh.details('https://hh.ru/vacancy/1', context('hh', () => ({ status: 404 }))), { page_status: 'not_found' });
});

test('Habr Career: full-text results are checked by title or specialization, the rest is counted', async () => {
  const cards = [
    page.habrCard(1), page.habrCard(2, { title: 'Разработчик интерфейсов' }),
    page.habrCard(3, { title: 'Системный аналитик', divisions: [{ title: 'Системный аналитик' }] }),
    page.habrCard(4, { remoteWork: false, locations: [{ title: 'Москва' }], qualification: 'Senior' }),
    page.habrCard(5, { publishedDate: { date: '2026-10-01T10:00:00+03:00' } }),
  ];
  const ctx = context('habr', () => page.habrSearch(cards, { pages: 3 }));
  const result = await habr.search({ queries: queries('frontend', 'фронтенд') }, ctx);
  assert.deepEqual(ctx.urls.map(u => u.searchParams.get('q')), ['frontend', 'фронтенд'], 'an old last card ends each walk');
  assert.equal(result.skipped, 1, 'a card seen by two requests counts once');
  const found = assertRecords(result.vacancies);
  assert.deepEqual(found.map(v => [v.id, v.work_format, v.requirements.seniority]), [['habr_1', 'remote', 'mid'], ['habr_2', 'remote', 'mid'], ['habr_4', 'office', 'senior']]);
});

test('Habr Career: a full page, an archived one and an unknown layout', () => {
  assert.deepEqual(habr.parseVacancy(page.habrVacancy(1, '<h4>О нас</h4><p>Vue</p>')), { page_status: 'ok', text: 'О нас\n\nVue\n\nТребуемые навыки: Vue.js', response_route: 'page' });
  assert.equal(habr.parseVacancy(page.habrVacancy(1, 'x', { archived: true })).closed, true);
  assert.equal(habr.parseVacancy('<html></html>'), null);
});

test('Himalayas: the API is asked for the permitted country and nothing else is opened', async () => {
  const jobs = [
    page.himalayasJob('a', { minSalary: 4000, maxSalary: 5000, currency: 'USD', salaryPeriod: 'monthly' }),
    page.himalayasJob('b', { seniority: ['Senior', 'Mid-level'], locationRestrictions: ['Armenia', 'Georgia'] }),
    page.himalayasJob('c', { title: 'Product Designer' }), page.himalayasJob('d', { pubDate: 1700000000 }),
  ];
  const ctx = context('himalayas', url => (url.searchParams.get('page') === '1' ? page.himalayasSearch(jobs) : page.himalayasSearch([])));
  const result = await himalayas.search({ queries: queries('frontend') }, ctx);
  assert.deepEqual(ctx.urls.map(u => [u.pathname, u.searchParams.get('country')]), [['/jobs/api/search', 'AM']]);
  assert.equal(himalayas.details, undefined);
  assert.equal(result.skipped, 1);
  const [a, b] = assertRecords(result.vacancies);
  assert.equal(result.vacancies.length, 2);
  assert.deepEqual([a.description, a.salary.period, a.location, a.availability.page_status], ['We build a Vue app.', 'month', 'Весь мир', 'ok']);
  assert.deepEqual([b.requirements.seniority, b.location, b.salary], ['mid', 'Armenia, Georgia', null]);
});

test('Telegram: posts become records with their own link, author and route', async () => {
  const posts = [
    page.telegramPost(10, 'Backend Engineer<br/>Acme is a company.<br/>Remote work.'),
    page.telegramPost(11, '🔹 <a href="https://jobs.example.com/1">Back-end engineer</a><br/>🔹 <a href="https://jobs.example.com/2">Front-end developer (Next.js)</a><br/>Acme is a software company.<br/>Hybrid (Yerevan, Armenia).'),
    page.telegramPost(12, 'Software Engineer<br/>в Пример — компания.<br/>Стек: Vue 3, Nuxt.<br/>Удалённая работа. Писать: @example_hr<br/>Больше вакансий: @otherchannel', { forwarded: true }),
    page.telegramPost(13, null),
  ];
  const ctx = context('telegram', () => page.telegramChannel(posts));
  const result = await telegram.search({ queries: [{ ...queries('forfrontend')[0], overlap_posts: 20 }] }, ctx);
  assert.equal(ctx.urls[0].href, 'https://t.me/s/forfrontend');
  assert.equal(result.queries[0].watermark, 13);
  const [vue, front] = assertRecords(result.vacancies);
  assert.equal(result.vacancies.length, 2);
  assert.deepEqual([front.id, front.title, front.company, front.work_format, front.location, front.response_route], ['telegram_forfrontend/11', 'Front-end developer (Next.js)', 'Acme', 'hybrid', 'Yerevan, Armenia', 'page']);
  assert.deepEqual([vue.title, vue.company, vue.work_format, vue.response_route, vue.contacts[0].value, vue.is_repost, vue.published_at], ['Software Engineer', 'Пример', 'remote', 'contact', '@example_hr', true, null]);
});

test('Telegram: the role is found in every layout the channels use, and is not taken from the description', async () => {
  const rows = [
    ['#middle #удаленка<br/><br/>Пример<br/>Frontend-разработчик<br/>Опыт работы: 3–6 лет<br/>Полная занятость<br/>-Разработка сайтов на Vue 3', 'Frontend-разработчик', 'Пример'],
    ['#middle #200k<br/>Пример<br/>Разработчик Node.js<br/>от 160 000 ₽ за месяц<br/>Опыт работы: 1–3 года<br/>-Взаимодействие с командой: фронтенд, QA', null],
    ['📑 Вакансия Frontend Engineer<br/>Полностью удаленно<br/>💎 Replika ищет frontend-разработчика для веб-воронок', 'Frontend Engineer', 'Replika'],
    ['🍽 IDT ищет Senior Node.js/Vue для платформы<br/>Гибрид в Минске.<br/>➡️ Навигация: Фронтенд • Избранные вакансии', 'IDT ищет Senior Node.js/Vue для платформы', 'IDT'],
    ['🏘 TrendTech ищет Senior Node.js-разработчика<br/>Удалённо.<br/>➡️ Навигация: Фронтенд • Избранные вакансии', null],
    ['Frontend-разработчик<br/>Международная продуктовая компания ищет разработчика', 'Frontend-разработчик', null],
    ['Frontend-разработчик (Vue)<br/>Удалённо<br/>Реклама. ООО «Пример»<br/>О рекламодателе', 'Frontend-разработчик (Vue)', null],
    ['🖥 Что спрашивают на собеседовании по фронтенду?<br/>Покажем в прямом эфире<br/>Реклама.', null],
    ['Intern backend developer<br/>в Пример — приложение.<br/>Больше вакансий в Frontend &amp; Node.js: @forfrontend', null],
    ['Frontend-разработчик Vue Nuxt | Смотреть вакансию<br/>Формат: удалённо<br/>Компания: Пример', 'Frontend-разработчик Vue Nuxt', 'Пример'],
    ['FRONTEND DEVELOPER (VUE/NUXT) | REMOTE GLOBAL #remote #itjob https://example.com/1 ' + 'x'.repeat(120), 'FRONTEND DEVELOPER (VUE/NUXT) | REMOTE GLOBAL', null],
    ['Frontend Developer (Vue 3, TypeScript) в Example<br/>📍Remote', 'Frontend Developer (Vue 3, TypeScript) в Example', 'Example'],
    ['«Пример» ищет Frontend-разработчика<br/>Гибрид', '«Пример» ищет Frontend-разработчика', 'Пример'],
    ['📃 Резюме Frontend Developer (Vue 3 / TS) от @example_user, от $2 000', null],
    ['Подборка джуновских вакансий<br/>Frontend:<br/>- Frontend-разработчик (Vue 3) в Пример', null],
  ];
  const ctx = context('telegram', () => page.telegramChannel(rows.map(([html], i) => page.telegramPost(i + 1, html))));
  const { vacancies } = await telegram.search({ queries: [{ ...queries('forfrontend')[0], overlap_posts: 20 }] }, ctx);
  const found = new Map(assertRecords(vacancies).map(v => [Number(v.id.split('/')[1]), [v.title, v.company]]));
  rows.forEach(([html, title, company], i) => assert.deepEqual(found.get(i + 1) ?? null, title && [title, company], html));
});

test('Telegram: the link leads to the vacancy, not to the channel or an article, and an email is a contact', async () => {
  const link = url => `<a href="${url}">тут</a>`;
  const bodies = [
    'Контакты: hr@example.com<br/>' + link('https://vk.com/example_job') + link('https://max.ru/example_job'),
    link('https://news.example.com/founder') + link('https://example.com/jobs/1-frontend'),
    '#frontend @forfrontend<br/>Писать: @example_hr',
  ];
  const ctx = context('telegram', () => page.telegramChannel(bodies.map((b, i) => page.telegramPost(i + 1, 'Frontend-разработчик<br/>' + b))));
  const { vacancies } = await telegram.search({ queries: [{ ...queries('forfrontend')[0], overlap_posts: 20 }] }, ctx);
  const [mail, site, chat] = assertRecords(vacancies).sort((a, b) => a.id < b.id ? -1 : 1);
  assert.deepEqual([mail.response_route, mail.contacts[0].type, mail.contacts[0].value], ['contact', 'email', 'hr@example.com']);
  assert.ok(!mail.description.includes('vk.com'));
  assert.equal(site.response_route, 'page');
  assert.ok(site.description.endsWith('https://example.com/jobs/1-frontend'));
  assert.equal(chat.contacts[0].value, '@example_hr');
});

test('Telegram: the city is read from its own line, "remote" is not a city', async () => {
  const lines = ['Регион: Минск<br/>Формат работы: #гибрид', '🗺 Барнаул.', '📍Remote', '📍Белград/Лисбон'];
  const ctx = context('telegram', () => page.telegramChannel(lines.map((l, i) => page.telegramPost(i + 1, 'Frontend-разработчик<br/>' + l))));
  const { vacancies } = await telegram.search({ queries: [{ ...queries('forfrontend')[0], overlap_posts: 20 }] }, ctx);
  assert.deepEqual(assertRecords(vacancies).sort((a, b) => a.id < b.id ? -1 : 1).map(v => [v.location, v.work_format]), [['Минск', 'hybrid'], ['Барнаул', 'unknown'], [null, 'remote'], ['Белград/Лисбон', 'unknown']]);
});

test('Telegram: reading goes back through older posts until the window or the last seen post', async () => {
  const history = Array.from({ length: 60 }, (_, i) => page.telegramPost(i + 1, 'Vue developer', { date: new Date(NOW - (60 - i) * 864e5).toISOString() }));
  const reply = url => { const before = Number(url.searchParams.get('before')) || 61, from = Math.max(0, before - 21); return page.telegramChannel(history.slice(from, before - 1), { before: from || null }); };
  const read = async query => { const ctx = context('telegram', reply); const r = await telegram.search({ queries: [{ ...queries('forfrontend')[0], overlap_posts: 5, ...query }] }, ctx); return [ctx.urls.length, r.vacancies.length, r.queries[0].status]; };
  assert.deepEqual(await read({}), [2, 30, 'checked']);
  assert.deepEqual(await read({ watermark: '55' }), [1, 10, 'checked']);
  const missing = await telegram.search({ queries: [{ ...queries('nochannel')[0], overlap_posts: 5 }] }, context('telegram', () => page.telegramChannel([])));
  assert.equal(missing.queries[0].status, 'unavailable');
  const groups = ['chat1', 'chat2', 'chat3', 'forfrontend'].map(key => ({ ...queries(key)[0], overlap_posts: 5 }));
  const ctxGroups = context('telegram', url => url.pathname === '/s/forfrontend' ? page.telegramChannel(history.slice(-3)) : '<div class="tgme_page_wrap"><div class="tgme_page">2 477 members</div></div>');
  const mixed = await telegram.search({ queries: groups }, ctxGroups);
  assert.deepEqual(mixed.queries.map(q => q.status), ['unavailable', 'unavailable', 'unavailable', 'checked']);
});
