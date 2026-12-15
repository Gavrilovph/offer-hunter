import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate as decide, MANDATORY_CRITERIA } from '../scripts/filter.js';
import { normalizeProfile } from '../scripts/profile.js';
import { FILTER_CASES } from './fixtures/filter-cases.js';
import { TEST_PROFILE } from './fixtures/profile.js';

import { assessmentHash } from '../scripts/assessment.js';

// Replay explicit agent observations for the legacy rule tests.
function evaluate(v, p, now, { role = 'match', language, evidence = v.notes || [] } = {}) {
  const a = {
    opportunity_id: v.id, input_hash: assessmentHash(v, p), role, requirements: 'match', summary: 'Test assessment',
    evidence: [{ criterion: 'role', classification: role, quote: v.description || v.title },
      { criterion: 'requirements', classification: 'match', quote: v.description || v.title },
      ...(language ? [{ criterion: 'language', term: language, classification: 'primary', quote: v.description }] : []),
      ...evidence].map(e => ({ ...e, snapshot_id: e.snapshot_id || v.id })),
  };
  return decide(v, p, now, a);
}

const NOW = new Date('2026-12-10T12:00:00Z');
const PROFILE = normalizeProfile(TEST_PROFILE).profile;

const vacancy = (title, description, over = {}) => ({
  schema_version: 1,
  id: 'test_1', source_id: 'test', source_vacancy_id: '1', source_kind: 'platform',
  title, description, company: null, location: null, countries: [],
  work_format: 'unknown', salary: null,
  published_at: '2026-12-08T10:00:00Z', discovered_at: NOW.toISOString(),
  date_issues: [], url: 'https://example.org/1', response_route: 'page', availability: { closed_signal: false, page_status: 'ok' },
  contacts: [], notes: [], requirements: {},
  ...over,
});

// Expectations changed by It-5 (P0-04). Each one is a deliberate fix, not a relaxation.
const OVERRIDES = {
  // «приветствуется» is an optional marker even inside a requirements list.
  'T-12': { decision: 'pass', why: '"приветствуется" = optional, не жёсткий блок' },
  // No headings, "будет плюсом, но не обязателен": optional by sentence markers (audit P0-04).
  'T-25': { decision: 'pass', why: '"будет плюсом, но не обязателен" = optional' },
  // Missing description: blockers cannot be checked, so the result is incomplete, not a pass.
  'T-30': { decision: 'needs_review', why: 'описание отсутствует — проверка блокеров неполная' },
  // Empty title: role cannot be confirmed — review instead of a silent pass/mismatch.
  'T-38': { decision: 'needs_review', why: 'a generic title does not prove a different profession' },
  'T-31': { decision: 'needs_review', why: 'пустой заголовок — роль не подтверждена' },
};

for (const tc of FILTER_CASES) {
  test(`${tc.id} ${tc.scenario}`, () => {
    const v = vacancy(tc.title, tc.desc, { requirements: { employment_type: tc.vac?.employment?.id ?? 'full' } });
    const role = tc.id === 'T-03' ? 'mismatch' : ['T-31', 'T-38'].includes(tc.id) ? 'unknown' : 'match';
    const r = evaluate(v, PROFILE, NOW, { role });
    const o = OVERRIDES[tc.id];
    if (o) return assert.equal(r.decision, o.decision, o.why);
    if (tc.expectedPass) assert.notEqual(r.decision, 'block', `${tc.notes} :: ${r.blocked_reason}`);
    else {
      assert.equal(r.decision, 'block', tc.notes);
      if (tc.reason) assert.ok((r.blocked_reason || '').startsWith(tc.reason), `reason "${r.blocked_reason}" !~ "${tc.reason}"`);
    }
    if (tc.extraCheck) assert.ok(tc.extraCheck({ ...r, checks: r.criteria.map(c => c.criterion) }), 'extra check');
  });
}

test('every mandatory criterion is always present, in order', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Описание'), PROFILE, NOW);
  assert.deepEqual(r.criteria.map(c => c.criterion), MANDATORY_CRITERIA);
});

// ---------- audit P0-04 ----------

const AUDIT = normalizeProfile({
  job_title: 'системный аналитик', user_blockers_tech: ['SAP'], geo_exclusions: ['RU-only', 'US'],
  work_format: 'remote', salary_floor: 300000, salary_currency: 'RUB', salary_period: 'month',
}).profile;
const crit = (r, name) => r.criteria.find(c => c.criterion === name);

test('R-F1 SAP only as "будет плюсом, не обязательно" is not a hard block', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Знание SAP будет плюсом, не обязательно.', { work_format: 'remote' }), AUDIT, NOW);
  assert.notEqual(r.decision, 'block');
  assert.equal(crit(r, 'tech_blockers').result, 'pass');
});

test('R-F2 "не только в России, можно из Армении" is not RU-only', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Работа не только в России, можно работать из Армении.', { work_format: 'remote' }), AUDIT, NOW);
  assert.notEqual(r.blocked_reason, 'RU-only');
  assert.notEqual(crit(r, 'geo').result, 'block');
});

test('RU-only stated only in the listing snippet blocks', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Условия: Удаленный формат работы.', { work_format: 'remote', description_snippet: 'зп не указана; senior; удалённо по РФ' }), AUDIT, NOW);
  assert.equal(r.blocked_reason, 'RU-only');
});

test('a frontend developer can hide fullstack and game roles by title', () => {
  const p = normalizeProfile({ job_title: 'Frontend-разработчик', role_exclusions: ['fullstack', 'full stack', 'фулстек', 'game developer'] }).profile;
  const reason = title => evaluate(vacancy(title, 'Разработка интерфейсов на Vue.'), p, NOW).blocked_reason;
  for (const title of ['Middle Fullstack Developer (React / Vue + Nest.js)', 'Fullstack-разработчик (PHP + Vue), Middle++', 'Frontend/Full-stack разработчик', 'Фулстек-разработчик', 'Middle Front-end Game Developer']) {
    assert.match(reason(title) || '', /^role-excluded:/, title);
  }
  assert.equal(reason('Frontend-разработчик (Vue)'), null);
});

test('remote work from the territory of Russia is RU-only unless other countries are listed', () => {
  const geo = text => evaluate(vacancy('Системный аналитик', text, { work_format: 'remote' }), AUDIT, NOW).blocked_reason;
  assert.equal(geo('Формат работы: удалённо (с территории РФ, UTC +3).'), 'RU-only');
  assert.equal(geo('Полностью удалённая работа из любой точки РФ.'), 'RU-only');
  assert.notEqual(geo('Удалённо с территории РФ и СНГ.'), 'RU-only');
  assert.notEqual(geo('Можно работать из любой точки России или других стран.'), 'RU-only');
});

test('null description -> needs_review (incomplete), never pass', () => {
  const r = evaluate(vacancy('Системный аналитик', null, { work_format: 'remote' }), AUDIT, NOW);
  assert.equal(r.decision, 'needs_review');
  assert.equal(crit(r, 'tech_blockers').complete, false);
});

test('"Office in USA" with work_format=office -> block (format and geo)', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Office in USA.', { work_format: 'office', location: 'New York, USA' }), AUDIT, NOW);
  assert.equal(r.decision, 'block');
  assert.equal(crit(r, 'work_format').result, 'block');
  assert.equal(crit(r, 'geo').result, 'block');
});

test('"join us" does not trigger US geo exclusion', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Join us! Remote work.', { work_format: 'office', location: 'Berlin' }), AUDIT, NOW);
  assert.notEqual(crit(r, 'geo').result, 'block');
});

const money = (min, max, period = 'month') => ({ min, max, currency: 'RUB', period, gross: null });

test('salary 50 000 RUB/month vs floor 300 000 -> block salary-below-floor', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Описание.', { work_format: 'remote', salary: money(50000, 50000) }), AUDIT, NOW);
  assert.equal(r.decision, 'block');
  assert.equal(r.blocked_reason, 'salary-below-floor');
});

for (const [min, max, expected] of [[150000, 220000, 'block'], [200000, 350000, 'review'], [350000, 450000, 'pass']]) {
  test(`salary ${min}-${max} vs floor 300 000 -> ${expected}`, () => {
    const r = evaluate(vacancy('Системный аналитик', 'Описание.', { work_format: 'remote', salary: money(min, max) }), AUDIT, NOW);
    assert.equal(crit(r, 'salary').result, expected);
  });
}

for (const [show, expected] of [[true, 'pass'], [false, 'block'], [undefined, 'pass']]) {
  test(`no salary with show_no_salary=${show} -> ${expected}`, () => {
    const p = normalizeProfile(show === undefined ? AUDIT : { ...AUDIT, show_no_salary: show }).profile;
    const r = evaluate(vacancy('Системный аналитик', 'Описание.', { work_format: 'remote' }), p, NOW);
    assert.equal(crit(r, 'salary').result, expected);
  });
}

test('USD salary without fx_rates -> review fx-rate-unavailable', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Описание.', { work_format: 'remote', salary: { min: 5000, max: 6000, currency: 'USD', period: 'month', gross: null } }), AUDIT, NOW);
  assert.equal(crit(r, 'salary').result, 'review');
  assert.equal(crit(r, 'salary').reason_code, 'fx-rate-unavailable');
  assert.equal(r.decision, 'needs_review');
});

test('semantic evidence: verified "required" quote blocks', () => {
  const desc = 'Требования:\nРабота с SAP S/4HANA каждый день.';
  const r = evaluate(vacancy('Системный аналитик', desc, { work_format: 'remote', notes: [{ criterion: 'tech_blocker', term: 'SAP', classification: 'required', quote: 'Работа с SAP S/4HANA каждый день', confidence: 'high' }] }), AUDIT, NOW);
  assert.equal(r.blocked_reason, 'blocker-tech:SAP');
});

test('semantic evidence with a quote absent from text is not trusted -> review', () => {
  const desc = 'Описание без упоминаний.';
  const r = evaluate(vacancy('Системный аналитик', desc, { work_format: 'remote', notes: [{ criterion: 'tech_blocker', term: 'SAP', classification: 'optional', quote: 'SAP будет плюсом', confidence: 'high' }] }), AUDIT, NOW);
  assert.equal(r.decision, 'needs_review');
  assert.ok(r.review_reasons.includes('assessment-invalid'));
});

test('semantic evidence "optional" overrides a requirements-section position', () => {
  const desc = 'Требования:\nSAP — используется соседней командой, вам не понадобится.';
  const r = evaluate(vacancy('Системный аналитик', desc, { work_format: 'remote', notes: [{ criterion: 'tech_blocker', term: 'SAP', classification: 'context', quote: 'SAP — используется соседней командой', confidence: 'high' }] }), AUDIT, NOW);
  assert.equal(crit(r, 'tech_blockers').result, 'pass');
});

test('one-line description: blocker in inline «Требования:» blocks despite a later «Будет плюсом:»', () => {
  const desc = 'Описание: Описания нет Задачи: Разработка новых фич Требования: Верстка (HTML+CSS) понимание: как работает браузер Работа с SAP с пониманием его механизмов Понимание паттернов Будет плюсом: Опыт работы с keycloak; Условия: Удаленный формат работы.';
  const r = evaluate(vacancy('Системный аналитик', desc, { work_format: 'remote' }), AUDIT, NOW);
  assert.equal(r.blocked_reason, 'blocker-tech:SAP');
});

test('one-line description: blocker in inline «Будет плюсом:» stays optional', () => {
  const desc = 'Требования: Верстка и интеграции Будет плюсом: Работа с SAP; Условия: Удаленный формат работы.';
  const r = evaluate(vacancy('Системный аналитик', desc, { work_format: 'remote' }), AUDIT, NOW);
  assert.equal(crit(r, 'tech_blockers').result, 'pass');
});

test('lowercase «word:» inside a sentence is not a section heading', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Проект: решать задачи: интеграции с SAP и шинами.', { work_format: 'remote' }), AUDIT, NOW);
  assert.equal(crit(r, 'tech_blockers').result, 'review');
});

test('unstructured mention without markers -> review (ambiguous), not block', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Проект связан с SAP и интеграциями.', { work_format: 'remote' }), AUDIT, NOW);
  assert.equal(crit(r, 'tech_blockers').result, 'review');
});

test('stale publication -> block freshness-stale', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Описание.', { work_format: 'remote', published_at: '2026-10-01T00:00:00Z' }), AUDIT, NOW);
  assert.equal(r.blocked_reason, 'freshness-stale');
});

test('unknown publication date -> needs_review', () => {
  const r = evaluate(vacancy('Системный аналитик', 'Описание.', { work_format: 'remote', published_at: null }), AUDIT, NOW);
  assert.equal(r.decision, 'needs_review');
});

test('history: applied blocks, dismissed blocks, possible duplicate reviews', () => {
  const base = vacancy('Системный аналитик', 'Описание.', { work_format: 'remote' });
  assert.equal(evaluate({ ...base, user_state: 'applied' }, AUDIT, NOW).blocked_reason, 'already-applied');
  assert.equal(evaluate({ ...base, user_state: 'dismissed' }, AUDIT, NOW).blocked_reason, 'dismissed-by-user');
  assert.equal(crit(evaluate({ ...base, possible_duplicates: [{ opportunity_id: 'x' }] }, AUDIT, NOW), 'history').result, 'review');
});

test('geo inclusions: unknown eligibility -> review; known outside -> block', () => {
  const p = normalizeProfile({ ...AUDIT, geo_inclusions: ['Armenia', 'Georgia'] }).profile;
  const unk = evaluate(vacancy('Системный аналитик', 'Описание.', { work_format: 'remote' }), p, NOW);
  assert.equal(crit(unk, 'geo').reason_code, 'eligible_countries_unknown');
  const out = evaluate(vacancy('Системный аналитик', 'Описание.', { work_format: 'remote', countries: ['Germany'] }), p, NOW);
  assert.equal(crit(out, 'geo').result, 'block');
});

test('english above profile -> review; work permit missing -> review', () => {
  const p = normalizeProfile({ ...AUDIT, english_level: 'B1', work_permit_countries: ['AM'] }).profile;
  const r = evaluate(vacancy('Системный аналитик', 'Fluent English required. You must be authorized to work in Germany.', { work_format: 'remote' }), p, NOW);
  assert.equal(crit(r, 'english').result, 'review');
  assert.equal(crit(r, 'work_permit').result, 'review');
});

// ---------- vacancy language ----------

const LANG = normalizeProfile({ job_title: 'frontend developer', vacancy_languages: ['RU', 'en'] }).profile;
const langOf = (title, desc, language = 'en') => crit(evaluate(vacancy(title, desc), LANG, NOW, { language }), 'language');

test('language: skip when vacancy_languages is not configured', () => {
  assert.equal(crit(evaluate(vacancy('Frontend Developer', 'Wir suchen dich.'), AUDIT, NOW), 'language').result, 'skip');
});

test('language: German, French, Spanish texts are blocked by text language', () => {
  const de = langOf('Frontend Developer (Vue.js)', 'Wir suchen einen Frontend Entwickler für unser Team. Du arbeitest mit Vue 3 und TypeScript und bist Teil eines agilen Teams, das an der Weiterentwicklung unserer Plattform arbeitet. Wir bieten dir flexible Arbeitszeiten und die Möglichkeit, remote zu arbeiten.', 'de');
  assert.equal(de.reason_code, 'vacancy-language:de');
  const fr = langOf('Développeur Frontend', 'Nous recherchons un développeur frontend pour rejoindre notre équipe. Vous travaillerez avec Vue.js et participerez à la conception des interfaces de la plateforme. Le poste est en télétravail complet avec des réunions dans la semaine.', 'fr');
  assert.equal(fr.reason_code, 'vacancy-language:fr');
  const es = langOf('Desarrollador Frontend', 'Buscamos un desarrollador frontend para nuestro equipo de producto. Trabajarás con Vue.js y colaborarás con el equipo de diseño para crear interfaces que los usuarios disfruten. Somos una empresa con trabajo remoto para toda la región.', 'es');
  assert.equal(es.reason_code, 'vacancy-language:es');
});

test('language: Russian and English texts pass, including heavy tech-term mixes', () => {
  assert.equal(langOf('Frontend-разработчик (Vue 3)', 'Ищем frontend-разработчика в продуктовую команду. Стек: Vue 3, Pinia, Vite, TypeScript, REST API, Tailwind CSS. Удалённо, полная занятость.', 'ru').result, 'pass');
  assert.equal(langOf('Frontend Developer', 'We are looking for a frontend developer to join our team. You will work with Vue 3 and Pinia on our checkout and payment flows. This is a fully remote role with flexible hours.').result, 'pass');
});

test('language: bilingual post with a substantial English part passes', () => {
  const r = langOf('Frontend Developer', 'We are looking for a frontend developer to join our team and work with Vue 3 on the web app. You will own features end to end. Wir freuen uns auf deine Bewerbung und das Team.');
  assert.equal(r.result, 'pass');
});

test('language: required foreign language in an English text is blocked', () => {
  for (const desc of [
    'Requirements: 2+ years with Vue. Fluent German is required for client communication.',
    'Requirements: Vue 3, Pinia. German (C1) and English (B2).',
    'You have fluency in English and German and enjoy working with clients.',
    'Requirements: Vue.js experience, Deutschkenntnisse auf C1-Niveau.',
  ]) assert.equal(langOf('Frontend Developer', desc).reason_code, 'language-required:de', desc);
  assert.equal(langOf('Angular Developer with German', 'Remote role for a frontend developer.').reason_code, 'language-required:de');
});

test('language: required foreign language in a Russian text is blocked', () => {
  assert.equal(langOf('Frontend-разработчик', 'Требования: опыт с Vue 3 от 2 лет, знание немецкого языка обязательно.').reason_code, 'language-required:de');
});

test('language: optional foreign language, nationality and lowercase words do not block', () => {
  for (const desc of [
    'Requirements: Vue 3, Pinia. German is a plus.',
    'Nice to have:\nFluent German.',
    'Будет плюсом знание немецкого языка.',
    'We are a German company building payment products for the EU market, the team works in English.',
    'You care about UI polish skills and pixel-perfect layouts with Vue.',
  ]) assert.equal(langOf('Frontend Developer', desc).result, 'pass', desc);
});

test('language: non-Latin scripts outside the list are blocked', () => {
  assert.equal(langOf('Frontend Developer', 'Ֆրոնտենդ ծրագրավորող, աշխատանք հեռավար, Vue 3 փորձ առնվազն երկու տարի, թիմում աշխատելու հմտություններ', 'hy').reason_code, 'vacancy-language:hy');
});

test('junior profile: senior grade only in normalized seniority (HireHi snippet) blocks', () => {
  const p = normalizeProfile({ ...AUDIT, job_title: 'frontend developer', experience_level: 'junior' }).profile;
  const r = evaluate(vacancy('frontend developer typescript / solidjs', 'Описание.', { work_format: 'remote', requirements: { seniority: 'senior' } }), p, NOW);
  assert.equal(r.blocked_reason, 'seniority-above-profile');
});

test('seniority: senior/lead titles block two grades below, adjacent grades pass', () => {
  const junior = normalizeProfile({ ...AUDIT, job_title: 'frontend developer', experience_level: 'junior' }).profile;
  const mid = normalizeProfile({ ...junior, experience_level: 'mid' }).profile;
  const expOf = (title, p, over = {}) => crit(evaluate(vacancy(title, 'Описание.', { work_format: 'remote', ...over }), p, NOW), 'experience');
  for (const t of ['Senior Frontend Developer', 'Sr. Frontend Developer', 'Старший frontend developer', 'Frontend Developer Team Lead'])
    assert.equal(expOf(t, junior).reason_code, 'seniority-above-profile', t);
  assert.equal(expOf('Frontend Developer', junior, { requirements: { seniority: 'mid' } }).result, 'pass');
  assert.equal(expOf('Senior Frontend Developer', mid).result, 'pass');
  assert.equal(expOf('Lead Frontend Developer', mid).reason_code, 'seniority-above-profile');
});

test('a verified semantic exclusion must name a profile rule and the right snapshot', () => {
  const v = vacancy('Системный аналитик', 'Основной стек — Angular и RxJS.', { work_format: 'remote' });
  const p = { ...AUDIT, semantic_rules: ['Angular как основной стек'] };
  const rule = { criterion: 'semantic_rule', classification: 'violation', term: p.semantic_rules[0], quote: 'Основной стек — Angular' };
  const check = over => evaluate(v, p, NOW, { evidence: [{ ...rule, ...over }] });
  assert.equal(check({}).blocked_reason, 'semantic-rule:' + rule.term);
  for (const over of [{ term: 'не задано' }, { quote: 'отсутствует' }, { snapshot_id: 'elsewhere' }, { classification: 'ambiguous' }]) {
    assert.equal(check(over).decision, 'needs_review');
  }
});

test('an invalid note cannot lift a hard block', () => {
  const v = vacancy('Системный аналитик', 'Работа в офисе', { work_format: 'office' });
  assert.equal(evaluate(v, AUDIT, NOW, { evidence: [{ criterion: 'role', classification: 'unknown', quote: 'x' }] }).blocked_reason, 'work-format-mismatch:office');
});

test('optional evidence cannot cancel a separate explicit requirement', () => {
  const v = vacancy('Системный аналитик', 'Обязателен опыт с SAP. Интеграция с SAP будет плюсом.', { work_format: 'remote' });
  const note = { criterion: 'tech_blocker', term: 'SAP', classification: 'optional', quote: 'Интеграция с SAP будет плюсом.' };
  assert.equal(evaluate(v, AUDIT, NOW, { evidence: [note] }).blocked_reason, 'blocker-tech:SAP');
});

// ---------- mirrors: aggregator cards and reposts need an open origin ----------

const MIRROR_PROFILE = normalizeProfile({ ...AUDIT, job_title: 'frontend developer', platforms: [{ name: 'Talnexa', domains: ['talnexa.ru'], kind: 'aggregator' }] }).profile;
const FULL_TEXT = 'Ищем разработчика интерфейсов в продуктовую команду. Задачи: развитие личного кабинета, новые экраны, код-ревью, покрытие тестами, работа с дизайнерами и аналитиками. Мы предлагаем гибкий график и обучение.';
const mirror = (over = {}) => vacancy('Frontend Developer', FULL_TEXT, { source_id: 'talnexa', work_format: 'remote', ...over });
const ORIGIN_OK = { url: 'https://career.habr.com/vacancies/1', chain: ['https://t.me/habr_career/76486'], page_status: 'ok', closed_signal: null, evidence: null };

test('mirror: aggregator card or repost without an origin is never a pass', () => {
  for (const v of [mirror(), mirror({ source_id: 'other', is_aggregator: true }), mirror({ source_id: 'telegram', is_repost: true })]) {
    const r = evaluate(v, MIRROR_PROFILE, NOW);
    assert.equal(r.decision, 'needs_review');
    assert.ok(r.review_reasons.includes('origin-not-found'));
  }
  assert.equal(evaluate(mirror({ source_id: 'habr' }), MIRROR_PROFILE, NOW).decision, 'pass');
});

test('mirror: open origin passes, unchecked or dead origin is reviewed, closed origin blocks', () => {
  assert.equal(evaluate(mirror({ origin: ORIGIN_OK }), MIRROR_PROFILE, NOW).decision, 'pass');
  assert.ok(evaluate(mirror({ origin: { ...ORIGIN_OK, page_status: 'unchecked' } }), MIRROR_PROFILE, NOW).review_reasons.includes('origin-unchecked'));
  assert.ok(evaluate(mirror({ origin: { ...ORIGIN_OK, page_status: 'not_found' } }), MIRROR_PROFILE, NOW).review_reasons.includes('origin-unavailable'));
  const closed = evaluate(mirror({ origin: { ...ORIGIN_OK, closed_signal: true, evidence: 'Вакансия в архиве' } }), MIRROR_PROFILE, NOW);
  assert.deepEqual([closed.decision, closed.blocked_reason, crit(closed, 'freshness').evidence], ['block', 'freshness-closed', 'Вакансия в архиве']);
});

test('mirror: a template description from card fields counts as missing', () => {
  const v = mirror({ origin: ORIGIN_OK, location: 'Удалённо · Москва', description: 'В вакансии указаны удалённая работа и Москва. Зарплата: 250 000–265 000 ₽.' });
  const r = evaluate(v, MIRROR_PROFILE, NOW);
  assert.equal(r.decision, 'needs_review');
  assert.equal(crit(r, 'tech_blockers').reason_code, 'description-missing');
});

test('closure stated in the text blocks any vacancy', () => {
  for (const text of [`${FULL_TEXT} UPD: вакансия закрыта.`, `${FULL_TEXT} Приём откликов завершён.`, `${FULL_TEXT} This position has been filled.`]) {
    const r = evaluate(vacancy('Frontend Developer', text, { work_format: 'remote' }), MIRROR_PROFILE, NOW);
    assert.equal(r.blocked_reason, 'freshness-closed', text);
  }
});

test('employer exclusion matches across legal forms', () => {
  const p = normalizeProfile({ ...AUDIT, employer_exclusions: ['Рога и Копыта'] }).profile;
  const r = evaluate(vacancy('Системный аналитик', 'Описание.', { work_format: 'remote', company: 'ООО «Рога и Копыта»' }), p, NOW);
  assert.equal(r.blocked_reason, 'employer-excluded:Рога и Копыта');
});

test('mandatory and optional requirements in one sentence have separate scopes', () => {
  for (const desc of ['SAP обязателен, а SQL будет плюсом', 'SAP желателен, но опыт с SAP обязателен',
    'SAP is optional and SAP is required for support', 'Required: SQL, SAP']) {
    const v = vacancy('Analyst', desc, { work_format: 'remote' });
    assert.equal(evaluate(v, AUDIT, NOW).blocked_reason, 'blocker-tech:SAP', desc);
  }
  assert.equal(langOf('Analyst', 'German is required, French is optional').reason_code, 'language-required:de');
  assert.equal(langOf('Analyst', 'German is not required. We build web apps.').result, 'pass');
});

test('optional evidence on one snapshot cannot clear a requirement on another', () => {
  const v = vacancy('Analyst', 'SAP будет плюсом.', { work_format: 'remote' });
  const other = { ...v, snapshot_id: 'test_1#2', description: 'Опыт с SAP обязателен.' };
  const result = evaluate({ ...v, snapshots: [v, other] }, AUDIT, NOW, {
    evidence: [{ criterion: 'tech_blocker', term: 'SAP', classification: 'optional', quote: v.description }],
  });
  assert.equal(result.blocked_reason, 'blocker-tech:SAP');
  assert.equal(crit(result, 'tech_blockers').source_id, other.snapshot_id);
});

test('unrelated, optional or disputed semantic violations require review', () => {
  const p = { ...AUDIT, semantic_rules: ['Angular как основной стек'] };
  const rule = { criterion: 'semantic_rule', classification: 'violation', term: p.semantic_rules[0] };
  for (const quote of ['Проектирование API', 'Angular будет плюсом', 'Не используем Angular', 'Основной стек Angular']) {
    const v = vacancy('Analyst', quote, { work_format: 'remote' });
    const evidence = [{ ...rule, quote }];
    if (quote.startsWith('Основной')) evidence.push({ ...rule, quote, classification: 'ambiguous' });
    assert.equal(evaluate(v, p, NOW, { evidence }).decision, 'needs_review', quote);
  }
});

test('missing route, unverified contact and conflicting formats stay visible', () => {
  const contact = { type: 'telegram', value: '@team', source_url: 'https://example.org/1' };
  for (const over of [{ response_route: null, contacts: [contact] }, { response_route: 'unknown', contacts: [contact] },
    { response_route: 'contact', contacts: [{ ...contact, source_url: null }] }, { response_route: 'contact', contacts: [] }]) {
    assert.equal(evaluate(vacancy('Analyst', 'Remote work.', over), AUDIT, NOW).decision, 'needs_review');
  }
  const v = vacancy('Analyst', 'Офис или удалённо', { work_format: 'remote' });
  assert.equal(evaluate(v, AUDIT, NOW).decision, 'needs_review');
  const a = { ...v, description: 'Анализ требований', work_format: 'office' };
  const b = { ...a, work_format: 'remote' };
  assert.equal(evaluate({ ...a, snapshots: [a, b] }, AUDIT, NOW).decision, 'needs_review');
});

test('a shared generic phrase or a required tag on an optional term cannot prove a violation', () => {
  const rule = 'Angular как основной стек';
  for (const [description, evidence] of [
    ['Основной стек Java', { criterion: 'semantic_rule', classification: 'violation', term: rule, quote: 'Основной стек Java' }],
    ['Angular не основной стек', { criterion: 'semantic_rule', classification: 'violation', term: rule, quote: 'Angular не основной стек' }],
    ['SAP будет плюсом', { criterion: 'tech_blocker', classification: 'required', term: 'SAP', quote: 'SAP' }],
  ]) {
    const v = vacancy('Analyst', description, { work_format: 'remote' });
    assert.equal(evaluate(v, { ...AUDIT, semantic_rules: [rule] }, NOW, { evidence: [evidence] }).decision, 'needs_review');
  }
});

test('short explicit language requirements in either word order override primary language', () => {
  for (const desc of ['Must speak German.', 'Немецкий обязателен.', 'Требуется немецкий.', 'Немецкий C1, французский желателен.']) {
    assert.equal(langOf('Analyst', desc).reason_code, 'language-required:de', desc);
  }
  assert.equal(langOf('Analyst', 'Немецкий не обязателен.').result, 'pass');
});
