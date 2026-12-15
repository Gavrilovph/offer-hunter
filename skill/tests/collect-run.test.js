import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkedinCards, linkedinLinks, linkedinPages, paste, search } from '../collectors/run.js';
import { RULES } from '../collectors/http.js';
import { nextBatch, saveAssessments } from '../scripts/assess.js';
import { runPipeline } from '../scripts/pipeline.js';
import { recover } from '../scripts/state.js';
import { confirm, importFile, setSearch } from '../scripts/user-profile.js';
import { RESUME_DRAFT } from './fixtures/resume-draft.js';
import * as page from './fixtures/pages.js';

const NOW = new Date('2026-12-15T12:00:00Z');
const SETTINGS = {
  job_title: 'Frontend-разработчик', keywords: ['frontend', 'фронтенд', 'vue'], role_aliases: [], core_stack: ['Vue'], user_blockers_tech: ['React'],
  experience_level: 'junior', work_format: ['remote'], office_locations: [], vacancy_languages: ['ru', 'en'], work_permit_countries: ['AM'],
  semantic_rules: [], geo_exclusions: [], role_exclusions: [], excluded_duties: [], employer_exclusions: [], user_blockers_global: [], english_level: null, geo_preference: null,
  salary_floor: null, salary_currency: null, salary_period: null, salary_gross: null, show_no_salary: true,
  platforms: ['hh.ru', 'career.habr.com', 'himalayas.app'], platform_exclusions: ['threads'], telegram_channels: ['forfrontend'], timezone: 'Asia/Yerevan',
};

function workspace(settings = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-collect-'));
  const resume = join(dir, 'resume.pdf');
  writeFileSync(resume, 'resume');
  importFile(dir, { ...RESUME_DRAFT, sources: [{ file: resume, kind: 'resume' }] }, NOW);
  confirm(dir, ['role-1', 'sk-1'], NOW);
  setSearch(dir, { ...SETTINGS, ...settings });
  return dir;
}

const VUE_TEXT = '<p>Разрабатывать интерфейсы на Vue 3 и поддерживать библиотеку компонентов.</p><p>Требования:</p><ul><li>Опыт с Vue от 2 лет</li></ul>';
const SITES = {
  'hh.ru': url => url.pathname.startsWith('/vacancy/') ? page.hhVacancy(VUE_TEXT)
    : page.hhSearch([page.hhCard(1), page.hhCard(2, { name: 'Senior Frontend Developer' }), page.hhCard(3, { name: 'Frontend-разработчик' })]),
  'career.habr.com': url => /\d$/.test(url.pathname) ? page.habrVacancy(7, VUE_TEXT) : page.habrSearch([page.habrCard(7)]),
  'himalayas.app': () => page.himalayasSearch([page.himalayasJob('a')]),
  't.me': () => page.telegramChannel([page.telegramPost(5, 'Vue developer<br/>Remote work. <a href="https://jobs.example.com/1">Job description</a>')]),
};
function network(over = {}) {
  const urls = [], sites = { ...SITES, ...over };
  return {
    urls, sleep: async () => {}, random: () => 0, now: NOW,
    fetch: async url => {
      urls.push(url);
      const reply = sites[new URL(url).host](new URL(url));
      return typeof reply === 'string' ? new Response(reply) : new Response('', reply);
    },
  };
}
const opened = (net, host) => net.urls.filter(u => u.startsWith(`https://${host}/vacanc`) && /\/\d+$/.test(u));
const byId = out => Object.fromEntries(out.sources.map(s => [s.source_id, s]));

test('one command turns the profile into vacancies that wait for assessment', async () => {
  const dir = workspace(), net = network();
  const out = await search(dir, net);
  assert.deepEqual(Object.fromEntries(out.sources.map(s => [s.source_id, [s.status, s.found]])), { hh: ['checked', 3], habr: ['checked', 1], himalayas: ['checked', 1], telegram: ['checked', 1] });
  assert.deepEqual(opened(net, 'hh.ru').sort(), ['https://hh.ru/vacancy/1', 'https://hh.ru/vacancy/3'], 'a senior title is rejected before its page is opened');
  assert.deepEqual([out.opportunities, out.to_assess, out.next_phase], [6, 5, 'assess']);
  assert.equal(opened(net, 'himalayas.app').length, 0);
});

test('a broken source never stops the others, and a refusal slows that source down next time', async () => {
  const dir = workspace();
  const out = await search(dir, network({ 'career.habr.com': () => ({ status: 403 }), 't.me': () => '<html>new layout</html>' }));
  const s = byId(out);
  assert.deepEqual([s.hh.status, s.himalayas.status, s.habr.status, s.telegram.status], ['checked', 'checked', 'unavailable', 'unavailable']);
  assert.match(s.habr.reason, /запретил/);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, 'collectors.json'), 'utf8')).stops), ['habr']);

  const pauses = [];
  await search(dir, { ...network(), fresh: true, now: new Date(NOW.getTime() + 8 * 3600e3), sleep: async ms => { pauses.push(ms); } });
  assert.ok(pauses.includes(RULES.pause_seconds.search[0] * 1000 * RULES.slow_factor));
});

test('pages that were not opened stay visible as unopened', async () => {
  const dir = workspace({ platforms: ['hh.ru'], telegram_channels: [] });
  const net = { ...network(), rules: { ...RULES, details_per_source: 1 } };
  const out = await search(dir, net);
  assert.deepEqual(opened(net, 'hh.ru'), ['https://hh.ru/vacancy/1'], 'the main stack goes first');
  assert.match(byId(out).hh.reason, /без полного текста: 1/);
  const texts = nextBatch(out.run_dir).vacancies.flatMap(v => v.snapshots.map(s => [s.snapshot_id, s.text != null]));
  assert.deepEqual(Object.fromEntries(texts), { hh_1: true, hh_3: false });
});

test('an interrupted search continues without repeating finished work', async () => {
  const dir = workspace();
  const sleep = async ms => { if (ms === RULES.pause_seconds.details[0] * 1000) throw new Error('killed'); };
  await assert.rejects(search(dir, { ...network(), sleep }), /killed/);
  const interrupted = recover(dir);
  assert.equal(interrupted.next_phase, 'enrich');

  const net = network(), out = await search(dir, net);
  assert.deepEqual([out.run_id, out.resumed, out.next_phase], [interrupted.run_id, true, 'assess']);
  assert.ok(net.urls.length && net.urls.every(u => /\/vacanc(?:y|ies)\/\d+$/.test(u)), 'search pages are not read twice');

  const again = network(), same = await search(dir, again);
  assert.deepEqual([same.run_id, same.next_phase, again.urls.length], [out.run_id, 'assess', 0], 'collected vacancies wait for assessment');
});

test('assessments are checked against the vacancy before they are saved, then the run can be finished', async () => {
  const dir = workspace({ platforms: ['hh.ru'], telegram_channels: [] });
  const { run_dir } = await search(dir, network());
  const { vacancies, profile, left } = nextBatch(run_dir);
  assert.equal(left, 2);
  assert.equal(nextBatch(run_dir, 1).vacancies.length, 1, 'a batch is limited by size but never empty');
  assert.ok(profile.skills.includes('Vue') && !JSON.stringify(profile).includes('contacts'));
  const answer = (v, quote) => ({
    opportunity_id: v.opportunity_id, revision: v.revision, role: 'match', requirements: 'match', summary: 'Vue и библиотека компонентов',
    evidence: [
      { snapshot_id: v.snapshots[0].snapshot_id, criterion: 'role', classification: 'match', quote },
      { snapshot_id: v.snapshots[0].snapshot_id, criterion: 'requirements', classification: 'match', quote: 'Опыт с Vue от 2 лет' },
      { snapshot_id: v.snapshots[0].snapshot_id, criterion: 'language', classification: 'primary', term: 'ru', quote: 'Опыт с Vue от 2 лет' },
    ],
  });
  const good = 'Разрабатывать интерфейсы на Vue 3';
  const first = saveAssessments(run_dir, [answer(vacancies[0], good), answer(vacancies[1], 'Придуманная цитата'), { ...answer(vacancies[1], good), revision: '000000000000' }]);
  assert.equal(first.saved, 1);
  assert.deepEqual(first.problems.map(p => p.reason), ['assessment-invalid', 'another revision of this vacancy']);
  assert.equal(first.problems[0].not_found[0].quote, 'Придуманная цитата');
  assert.equal(nextBatch(run_dir).left, 1);
  assert.deepEqual(saveAssessments(run_dir, [answer(vacancies[1], good)]), { saved: 1, problems: [], left: 0 });

  const summary = runPipeline('evaluate', run_dir, { now: NOW }).evaluate;
  assert.deepEqual([summary.unassessed, summary.block], [0, 1]);
  const report = join(dir, 'reports', '2026-12-15.md');
  runPipeline('report', run_dir, { now: NOW, reportPath: report });
  assert.equal(runPipeline('finish', run_dir, { now: NOW }).finish.status, 'completed');
  assert.ok(existsSync(report));
  await assert.rejects(search(dir, network()), /already collected today/);
});

test('pasted vacancies go through the same checks without any request', () => {
  const dir = workspace();
  assert.throws(() => paste(dir, [{ title: 'Vue developer', text: 'x' }], { now: NOW }), /url/);
  const out = paste(dir, [
    { url: 'https://jobs.example.com/vue-1', title: 'Vue developer', company: 'Acme', text: 'We need a Vue developer. Remote.' },
    { url: 'https://hh.ru/vacancy/77?from=share', title: 'Frontend-разработчик', text: 'Vue, удалённо' },
  ], { now: NOW });
  assert.deepEqual([out.opportunities, out.to_assess, out.next_phase], [2, 2, 'assess']);
  assert.ok(out.sources.every(s => s.status !== 'checked'), 'a pasted vacancy does not count as a search');
  assert.deepEqual(nextBatch(out.run_dir).vacancies.map(v => v.snapshots[0].snapshot_id).sort(), ['hh_77', 'jobs-example_vue-1']);
});

test('a LinkedIn vacancy is one vacancy under every link to it', () => {
  const item = (url, text = 'We need a Vue developer. Remote.') => ({ url, title: 'Vue developer', company: 'Acme', text });
  const links = ['https://www.linkedin.com/jobs/view/4100000001/?trackingId=x', 'https://www.linkedin.com/jobs/search/?currentJobId=4100000001&keywords=vue', 'https://am.linkedin.com/jobs/view/vue-developer-at-acme-4100000001?refId=1'];
  const same = paste(workspace(), links.map(url => item(url)), { now: NOW });
  assert.equal(same.opportunities, 1);
  const [vacancy] = nextBatch(same.run_dir).vacancies;
  assert.deepEqual([vacancy.opportunity_id, vacancy.snapshots[0].url], ['src:linkedin:4100000001', 'https://www.linkedin.com/jobs/view/4100000001/']);
  const lists = ['4100000001', '4100000002'].map(id => item(`https://www.linkedin.com/jobs/search/?currentJobId=${id}`, 'Text of ' + id));
  assert.equal(paste(workspace(), lists, { now: NOW }).opportunities, 2, 'two vacancies opened in one list are not merged');
  assert.throws(() => paste(workspace(), [item('https://www.linkedin.com/jobs/search/?keywords=vue')], { now: NOW }), /open the vacancy itself/);
});

const LINKEDIN_CARDS = [{ region: 'EMEA', cards: [
  { id: '4400000001', lines: ['Frontend Developer', 'Acme', 'Germany (Remote)', '2 days ago', 'Easy Apply'] },
  { id: '4400000002', lines: ['Senior Frontend Engineer', 'Acme', 'EMEA (Remote)', '1 day ago'] },
  { id: '4400000003', lines: ['Vue.js Developer', 'Beta', 'Lisbon, Portugal (Hybrid)', 'Viewed'] },
  { id: '4400000004', lines: ['Data Engineer', 'Beta', 'EMEA (Remote)', '1 day ago'] },
  { id: '4400000005', lines: ['Web Developer', 'Gamma', 'Lagos', '3 days ago'] },
  { id: '4400000006', lines: ['Frontend Developer', 'Delta', 'Spain (Remote)', 'Applied 3 days ago'] },
] }, { region: 'EMEA', cards: [{ id: '4400000001', lines: ['Frontend Developer', 'Acme', 'Germany (Remote)', 'Viewed'] }] }];

test('LinkedIn cards are filtered before any vacancy is opened, the read ones go on to assessment', () => {
  const dir = workspace();
  const out = linkedinCards(dir, LINKEDIN_CARDS, { now: NOW });
  assert.equal(out.cards, 6, 'a vacancy from two pages is counted once');
  assert.deepEqual(out.skipped, { 'офис или гибрид в другом городе': 1, 'не подошли по заголовку': 1, 'уже откликались на LinkedIn': 1 });
  assert.deepEqual(out.applied.map(v => v.url), ['https://www.linkedin.com/jobs/view/4400000006/']);
  assert.deepEqual(out.open.map(v => v.id).sort(), ['4400000001', '4400000005'], 'a senior title is rejected by the profile rules');

  assert.throws(() => linkedinPages(dir, [{ id: '4400000002', top: 'Acme', text: 'Vue' }], { now: NOW }), /not asked for/);
  const read = linkedinPages(dir, [{ id: '4400000001', top: 'Acme\n\nFrontend Developer\n\nGermany · 2 days ago\n\nRemote\nEasy Apply\nSave', text: 'We build interfaces with Vue 3.' }], { now: NOW });
  assert.deepEqual([read.next_phase, read.to_assess, byId(read).linkedin.status], ['assess', 2, 'partial']);
  assert.match(byId(read).linkedin.reason, /без полного текста: 1/);
  const texts = Object.fromEntries(nextBatch(read.run_dir).vacancies.map(v => [v.opportunity_id, v.snapshots[0].text]));
  assert.equal(texts['src:linkedin:4400000001'], 'Acme · Frontend Developer · Germany · 2 days ago · Remote\n\nWe build interfaces with Vue 3.');
  assert.equal(texts['src:linkedin:4400000005'], null, 'an unopened vacancy has no text');
  assert.throws(() => linkedinPages(dir, [], { now: NOW }), /no LinkedIn run is waiting/);
});

test('LinkedIn is searched once a day unless the user asks again', () => {
  const dir = workspace();
  assert.ok(linkedinLinks(dir, { now: NOW }).length);
  writeFileSync(join(dir, 'sources.json'), JSON.stringify({ schema_version: 1, links: {}, sources: { linkedin: { last_attempt_at: NOW.toISOString(), last_successful_scan_at: null, last_full_rescan_at: null, last_status: 'partial', fingerprint: null, queries: {} } } }));
  assert.throws(() => linkedinLinks(dir, { now: NOW }), /already searched today/);
  assert.ok(linkedinLinks(dir, { now: NOW, fresh: true }).length);
  assert.ok(linkedinLinks(dir, { now: new Date('2026-12-16T12:00:00Z') }).length);
});
