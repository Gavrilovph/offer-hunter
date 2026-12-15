// Expected reasons and admissible body fragments are independent of the evaluator.
// A structured fact (history, date, origin, etc.) is checked by its own reason code.
// A missing body cannot provide a quote, even if the title matches.
const cases = [];
function add(group, expected, reason, text, raw = {}, assessment = {}, profile = {}, fragments = [text]) {
  cases.push({ group, expected, reason, allowed_quotes: text?.trim() ? fragments : [], text, raw, assessment, profile });
}
for (const task of ['REST', 'BPMN', 'SQL', 'API', 'UML', 'Kafka', 'ERP', 'ETL', 'XML', 'JSON']) {
  add('match', 'pass', 'role-match', 'Ищем системного аналитика для работы с ' + task);
}
for (const title of ['Integration specialist', 'Data specialist', 'Менеджер интеграций', 'Analyst', 'Solution consultant']) {
  add('role', 'pass', 'role-match', 'Ищем системного аналитика для проектирования API', { title });
}
for (const title of ['Business Analyst', 'Консультант', 'Solution Architect']) {
  add('role', 'needs_review', 'role-adjacent', 'Смежные задачи проектирования и консультирования', { title }, { role: 'adjacent' });
}
for (const title of ['Повар', 'Тренер']) add('role', 'block', 'role-mismatch', 'Ищем специалиста на должность ' + title, { title }, { role: 'mismatch' });
for (const text of ['Опыт с SAP обязателен', 'Требования: SAP', 'Нужно знание SAP', 'Must have: SAP']) {
  add('tech', 'block', 'blocker-tech:SAP', text);
}
add('tech', 'block', 'blocker-tech:SAP', 'SAP is required. SAP is optional for another team.', {}, {}, {}, ['SAP is required']);
for (const text of ['SAP будет плюсом', 'Не используем SAP', 'SAP not required', 'Без SAP', 'Желательно знание SAP']) {
  add('tech', 'pass', 'no-required-tech-blocker', text);
}
add('location', 'pass', 'geo-no-exclusion-found', 'Удалённо не только в России');
add('location', 'block', 'RU-only', 'Удалённо только по РФ');
add('location', 'block', 'work-format-mismatch:office', 'Только офис', { work_format: 'office' });
add('location', 'needs_review', 'format-ambiguous', 'Можно работать в офисе или удалённо', { work_format: 'unknown' });
add('location', 'needs_review', 'english-above-profile:C1', 'Нужен English C1', {}, {}, { english_level: 'A2' });
add('location', 'needs_review', 'work-permit-required:DE', 'Требуется разрешение', { work_permit_countries_required: ['DE'] }, {}, { work_permit_countries: ['AM'] });
add('location', 'block', 'language-required:de', 'Only native German speakers', {}, { language: 'de' }, { vacancy_languages: ['ru', 'en'] });
add('location', 'needs_review', 'eligible_countries_unknown', 'География не указана', {}, {}, { geo_inclusions: ['AM'] });
const text = 'Мы ищем системного аналитика для развития нашей большой платформы интеграций и проектирования интерфейсов вместе с командой инженеров в распределённой среде';
const origin = { url: 'https://example.org/1', page_status: 'ok' };
for (const mirror of [{ is_aggregator: true }, { is_repost: true }]) {
  add('origin', 'pass', 'fresh', text, { ...mirror, origin });
  add('origin', 'block', 'freshness-closed', text, { ...mirror, origin: { ...origin, closed: true } });
  add('origin', 'needs_review', 'origin-not-found', text, mirror);
  add('origin', 'needs_review', 'origin-unavailable', text, { ...mirror, origin: { ...origin, page_status: 'error' } });
}
add('missing', 'needs_review', 'description-missing', null);
add('missing', 'needs_review', 'description-missing', '  ');
add('missing', 'needs_review', 'publication-date-unknown', text, { published_at: null });
add('missing', 'needs_review', 'date-invalid', text, { published_at: 'invalid' });
add('missing', 'needs_review', 'page-unavailable', text, { page_status: 'not_found' });
add('missing', 'needs_review', 'route-unknown', text, { response_route: null });
add('missing', 'needs_review', 'requirements-partial', text, {}, { requirements: 'partial' });
for (const state of ['applied', 'dismissed', 'reviewed', 'seen']) {
  add('history', ['seen', 'reviewed'].includes(state) ? 'pass' : 'block',
    ({ applied: 'already-applied', dismissed: 'dismissed-by-user' })[state] || 'seen-before', text, {}, {}, { history: [{ id: 'hh_1', state }] });
}
add('history', 'block', 'employer-excluded:Excluded', text, { company: 'Excluded' }, {}, { employer_exclusions: ['Excluded'] });
add('history', 'block', 'freshness-stale', text, { published_at: '2020-01-01' });
add('history', 'block', 'freshness-closed', text, { closed: true });
export const SEARCH_CASES = cases;
