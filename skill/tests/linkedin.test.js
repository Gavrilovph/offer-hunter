import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCard, parseCards, parsePage, searchLinks, skipReason } from '../collectors/linkedin.js';

const NOW = new Date('2026-12-15T12:00:00Z');
const PROFILE = { job_title: 'Frontend-разработчик', role_aliases: ['Фронтенд-разработчик', 'Frontend Developer'], keywords: ['фронтенд', 'frontend'], core_stack: ['Vue', 'Nuxt'], max_vacancy_age_days: 7, office_locations: ['Ереван', 'Yerevan'], work_permit_countries: ['AM'] };
const card = (...lines) => parseCard({ id: '4400000001', lines }, NOW);

test('the searches follow the profile: remote by role and stack, on site only where the user may work', () => {
  const links = searchLinks(PROFILE, { pages: 2 });
  assert.deepEqual(links.map(s => [s.keywords, s.region]), [['Frontend Developer', 'EMEA'], ['Vue', 'EMEA'], ['frontend', 'Armenia']]);
  const [first, second] = links[0].pages.map(u => new URL(u));
  assert.equal(first.searchParams.get('f_TPR'), 'r604800', 'only the period from the profile');
  assert.equal(first.searchParams.get('start'), null);
  assert.equal(second.searchParams.get('start'), '25');
  assert.equal(new URL(links[2].pages[0]).searchParams.get('f_SAL'), null, 'on-site jobs are kept in the user\'s country');
  assert.deepEqual(searchLinks({ ...PROFILE, office_locations: [] }, { pages: 1 }).map(s => s.region), ['EMEA', 'EMEA']);
});

test('another profession is searched by its own English title', () => {
  const analyst = { job_title: 'Аналитик данных', role_aliases: ['Data Analyst'], keywords: ['аналитик', 'analyst'], core_stack: [], office_locations: ['Yerevan'], work_permit_countries: ['AM'] };
  assert.deepEqual(searchLinks(analyst, { pages: 1 }).map(s => [s.keywords, s.region]), [['Data Analyst', 'EMEA'], ['analyst', 'Armenia']]);
  assert.deepEqual(searchLinks({ job_title: 'SMM', core_stack: ['SMM'] }, { pages: 1 }).map(s => s.keywords), ['SMM'], 'the same words are searched once');
  assert.deepEqual(searchLinks({ job_title: 'Бухгалтер', keywords: ['accountant'] }, { pages: 1 }).map(s => s.keywords), ['accountant']);
  assert.throws(() => searchLinks({ job_title: 'Бухгалтер', keywords: ['бухгалтер'] }, { pages: 1 }), /job title in English/);
});

test('the regions come from the settings when they are there', () => {
  const linkedin_regions = [{ id: '1001', name: 'Germany', remote: true }, { id: '1002', name: 'Berlin', remote: false }];
  const links = searchLinks({ ...PROFILE, linkedin_regions }, { pages: 1 });
  assert.deepEqual(links.map(s => [s.keywords, s.region]), [['Frontend Developer', 'Germany'], ['Vue', 'Germany'], ['frontend', 'Berlin']]);
  assert.deepEqual(links.map(s => new URL(s.pages[0]).searchParams.get('f_SAL') !== null), [true, true, false]);
  const cards = [{ id: '4400000001', lines: ['Frontend Developer', 'Acme', 'Berlin (Hybrid)'] }];
  assert.equal(parseCards([{ region: 'Berlin', cards }], { ...PROFILE, linkedin_regions }, NOW).length, 1);
  assert.throws(() => parseCards([{ region: 'EMEA', cards }], { ...PROFILE, linkedin_regions }, NOW), /expected Germany or Berlin/);
});

test('an office job is kept when any city suits the user', () => {
  const job = { title: 'Vue Developer', work_format: 'hybrid', location: 'Berlin' }, queries = [{ key: 'vue' }];
  assert.equal(skipReason(job, queries, { work_format: ['hybrid'], office_locations: [] }), null);
  assert.equal(skipReason(job, queries, { work_format: ['remote'], office_locations: [] }), 'офис или гибрид в другом городе');
  assert.equal(skipReason(job, queries, PROFILE), 'офис или гибрид в другом городе');
});

test('neighbouring front-end titles are kept only for a front-end profile', () => {
  const web = { title: 'Web Developer', work_format: 'remote' };
  assert.equal(skipReason(web, [{ key: 'frontend' }], PROFILE), null);
  assert.equal(skipReason(web, [{ key: 'фронтенд' }], PROFILE), null);
  assert.equal(skipReason(web, [{ key: 'analyst' }], {}), 'не подошли по заголовку');
  assert.equal(skipReason({ title: 'Senior Data Analyst', work_format: 'remote' }, [{ key: 'analyst' }], {}), null);
});

test('a page from another region is refused', () => {
  const cards = [{ id: '4400000001', lines: ['Frontend Developer', 'Acme', 'Germany (Remote)'] }];
  assert.equal(parseCards([{ region: 'EMEA', cards }, { region: 'Armenia', cards }], PROFILE, NOW).length, 1);
  assert.throws(() => parseCards([{ region: 'United States', cards }], PROFILE, NOW), /region "United States"/);
  assert.throws(() => parseCards([{ region: 'EMEA', cards: [] }], PROFILE, NOW), /with cards/);
});

test('a card gives the format, the date and the salary only when it states them', () => {
  const full = card('Frontend Developer', 'Acme', 'Madrid (Remote)', '32K EUR/yr - 35K EUR/yr', '42 minutes ago');
  assert.deepEqual([full.location, full.work_format, full.published_at], ['Madrid', 'remote', '2026-12-15T11:18:00.000Z']);
  assert.deepEqual([full.salary_min, full.salary_max, full.salary_currency, full.salary_period], [32000, 35000, 'EUR', 'year']);
  const hourly = card('Frontend Developer', 'Acme', 'Lisbon, Portugal (Hybrid)', '$65/hr - $120/hr');
  assert.deepEqual([hourly.work_format, hourly.salary_min, hourly.salary_max, hourly.salary_currency, hourly.salary_period], ['hybrid', 65, 120, 'USD', 'hour']);
  assert.equal(card('Frontend Developer', 'Acme', 'Berlin (On-site)', '4,000 EUR/month').salary_min, 4000);
  const bare = card('Frontend Developer', 'Acme', 'Lagos', 'Viewed');
  assert.deepEqual([bare.work_format, bare.published_at, bare.salary_min], [null, null, undefined]);
  assert.throws(() => parseCard({ id: 'job', lines: ['x'] }, NOW), /expected an id/);
});

test('a page adds what the card left out, without the buttons around it', () => {
  const page = parsePage({ id: '4400000001', top: 'Acme\n\nFrontend Developer\n\nLagos · 3 days ago · Over 100 applicants\n\nHybrid\nApply\nSaved', text: 'Vue 3 interfaces' }, NOW);
  assert.equal(page.work_format, 'hybrid');
  assert.equal(page.published_at, '2026-12-12T12:00:00.000Z');
  assert.equal(page.text, 'Acme · Frontend Developer · Lagos · 3 days ago · Over 100 applicants · Hybrid\n\nVue 3 interfaces');
});

test('a closed vacancy and an unread page are not descriptions', () => {
  assert.deepEqual(parsePage({ id: '4400000001', top: 'Acme\nNo longer accepting applications', text: 'Vue 3' }, NOW), { page_status: 'ok', closed: true, text: '' });
  assert.deepEqual(parsePage({ id: '4400000001', top: 'Acme', text: null }, NOW), { page_status: 'error' });
});
