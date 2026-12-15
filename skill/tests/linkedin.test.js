import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCard, parseCards, parsePage, searchLinks } from '../collectors/linkedin.js';

const NOW = new Date('2026-12-15T12:00:00Z');
const PROFILE = { core_stack: ['Vue', 'Nuxt'], max_vacancy_age_days: 7, office_locations: ['Ереван', 'Yerevan'], work_permit_countries: ['AM'] };
const card = (...lines) => parseCard({ id: '4400000001', lines }, NOW);

test('the searches follow the profile: remote by role and stack, on site only where the user may work', () => {
  const links = searchLinks(PROFILE, { pages: 2 });
  assert.deepEqual(links.map(s => [s.keywords, s.region]), [['Frontend Developer', 'EMEA'], ['Vue', 'EMEA'], ['Frontend', 'Armenia']]);
  const [first, second] = links[0].pages.map(u => new URL(u));
  assert.equal(first.searchParams.get('f_TPR'), 'r604800', 'only the period from the profile');
  assert.equal(first.searchParams.get('start'), null);
  assert.equal(second.searchParams.get('start'), '25');
  assert.equal(new URL(links[2].pages[0]).searchParams.get('f_SAL'), null, 'on-site jobs are kept in the user\'s country');
  assert.deepEqual(searchLinks({ ...PROFILE, office_locations: [] }, { pages: 1 }).map(s => s.region), ['EMEA', 'EMEA']);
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
