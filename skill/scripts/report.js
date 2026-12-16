import { readFileSync } from 'node:fs';
import { assertValid } from './validate.js';
import { safeUrl, verifiedContact } from './normalize.js';
import { setting, STATUS_RU, PLATFORMS } from './config.js';
import { describe } from './applications.js';
import { AGE_LABELS_RU, AVAILABILITY_LABELS_RU } from './freshness.js';
import { stripTracking } from './dedup.js';

const TEMPLATE_URL = new URL('../templates/report.md', import.meta.url);

// Locked section order. Changing it requires explicit user agreement.
export const SECTIONS = Object.freeze([
  'Авто-отклики', 'TG-сообщения отправлены', 'Требуют ручного отклика', 'Черновики писем', 'Заблокированы / Plus',
  'Новые платформы — результаты поиска', 'Что сделать вручную', 'Список новых платформ этого запуска',
]);

// Blocked for these reasons: counted in the section, not listed (user asked not to see / RU-only rule 8c / dead vacancies).
export const HIDDEN_BLOCK_REASONS = Object.freeze(['already-applied', 'dismissed-by-user', 'RU-only', 'freshness-stale', 'freshness-closed']);

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

const LABELS = {
  'probation-hh': 'стажировка (тип занятости hh)', intern: 'стажировка', junior: 'junior-позиция',
  'role-mismatch': 'не та роль', 'role-excluded': 'исключённая роль', 'RU-only': 'только РФ',
  'geo-excluded': 'гео-исключение', 'geo-not-included': 'страна вне списка', 'work-format-mismatch': 'формат работы', 'office-elsewhere': 'офис в другом городе', 'office-location-unknown': 'город офиса не указан',
  'salary-below-floor': 'зарплата ниже порога', 'no-salary': 'зарплата не указана',
  'blocker-global': 'исключённая тема', 'employer-excluded': 'исключённый работодатель', 'blocker-tech': 'технология в требованиях',
  'freshness-stale': 'устарела', 'freshness-closed': 'закрыта', 'already-applied': 'уже откликались', 'dismissed-by-user': 'скрыта пользователем', 'applied-similar-role': 'решите, откликаться ли ещё раз в эту компанию',
  eligible_countries_unknown: 'страны найма не указаны', 'format-not-stated': 'формат работы не указан', 'format-ambiguous': 'формат работы неоднозначен',
  'salary-invalid': 'некорректная вилка зарплаты', 'salary-range-overlaps-floor': 'вилка пересекает порог', 'salary-open-range': 'вилка без нижней границы',
  'pay-period-unknown': 'период оплаты не указан', 'pay-period-not-comparable': 'оплата не помесячная',
  'salary-currency-unknown': 'валюта не указана', 'fx-rate-unavailable': 'нет курса валюты', 'tax-basis-differs': 'налоги в зарплате и в вашем пороге учтены по-разному',
  'profile-currency-missing': 'в профиле нет валюты', 'global-blocker-negated': 'исключённая тема упомянута с отрицанием',
  'borderline-blocker': 'возможно, обязательна технология', 'description-missing': 'нет описания', 'checked-title-only': 'проверен только заголовок',
  'date-invalid': 'дата некорректна', 'publication-date-unknown': 'дата публикации неизвестна', 'page-unavailable': 'страница недоступна',
  'origin-not-found': 'первоисточник не найден', 'origin-unchecked': 'первоисточник не проверен', 'origin-unavailable': 'первоисточник недоступен',
  'possible-duplicate': 'возможный дубль', 'work-permit-required': 'нужно разрешение на работу',
  'english-above-profile': 'нужен английский', 'experience-above-profile': 'требуемый опыт выше',
  'vacancy-language': 'вакансия на другом языке', 'language-required': 'требуется язык',
  'seniority-above-profile': 'уровень выше вашего', 'semantic-rule': 'по правилу профиля',
  'assessment-missing': 'нет оценки агента', 'assessment-invalid': 'оценка не подтверждена', 'assessment-stale': 'оценка устарела',
  'assessment-unsubstantiated': 'нет цитаты из описания', 'role-adjacent': 'смежная роль', 'role-unknown': 'роль не определена',
  'requirements-unknown': 'требования неясны', 'requirements-partial': 'частичное соответствие требованиям',
  'requirements-mismatch': 'требования не совпадают с профилем', 'route-unknown': 'маршрут отклика не определён',
  'skill-unconfirmed': 'не подтверждён обязательный навык',
  'language-unknown': 'язык не подтверждён', 'page-unchecked': 'страница не проверена',
  'semantic-uncertain': 'проверить правило', 'source-conflict': 'данные источников расходятся',
};
export const labelOf = code => {
  const i = code.indexOf(':');
  const [head, tail] = i === -1 ? [code, null] : [code.slice(0, i), code.slice(i + 1)];
  return (LABELS[head] || head) + (tail ? `: ${tail}` : '');
};

const reasonOf = (r, code) => {
  const c = r.evaluation.criteria.find(c => c.reason_code === code);
  return (code === 'role-mismatch' || code.startsWith('semantic-rule:')) && c?.evidence
    ? labelOf(code) + ' — «' + c.evidence + '»' : labelOf(code);
};

const escapeText = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/\\/g, '&#92;').replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/[*~\x60]/g, c => '&#' + c.charCodeAt(0) + ';');
const cell = s => escapeText(s ?? '—').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim() || '—';
const link = (text, url) => {
  if (!url) return cell(text);
  if (!safeUrl(url)) throw new Error('invalid HTTPS URL');
  return '[' + cell(text) + '](' + url.replace(/[()|]/g, c => '%' + c.charCodeAt(0).toString(16)) + ')';
};
const table = (head, rows) => (rows.length ? [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map(r => `| ${r.join(' | ')} |`)].join('\n') : null);

const linkOf = r => {
  const url = r.source_kind === 'telegram' ? r.tg_message_link : r.origin?.url && !r.origin.closed_signal && r.origin.page_status === 'ok' ? r.origin.url
    : r.source_kind === 'threads' ? r.post_url || r.url : r.url || r.post_url || r.tg_message_link;
  return url ? stripTracking(url) : null;
};
const PLATFORM_NAMES = new Map(PLATFORMS.map(p => [p.source_id, p.name]));
const platformOf = r => (r.source_kind === 'telegram' && r.source_channel ? `Telegram @${r.source_channel}` : PLATFORM_NAMES.get(r.source_id) || r.platform);
const plural = (n, one, few, many) => (n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many);

function freshnessCell(r) {
  const freshness = r.evaluation.criteria.find(c => c.criterion === 'freshness');
  const f = freshness?.detail;
  if (!f) return '—';
  if (freshness.result === 'review' && f.age_status === 'fresh') {
    return `публикации ${f.age_days} дн. · ⚠️ ${labelOf(freshness.reason_code)}`;
  }
  const age = AGE_LABELS_RU[f.age_status] + (f.age_days != null ? `, ${f.age_days} дн.` : '');
  return f.availability_status === 'active' || f.availability_status === 'unknown' ? age : `${age} · ⚠️ ${AVAILABILITY_LABELS_RU[f.availability_status]}`;
}

const letterAnchor = n => `letter-${n}`;

// The vacancy link is already in the title column; this column holds only the route and notes.
function howToApply(r, letterNo) {
  const parts = [];
  const contacts = (r.contacts || []).filter(verifiedContact).map(c => c.value);
  if (contacts.length) parts.push(cell(`контакт: ${contacts.join(', ')}`));
  if (r.source_kind === 'telegram' && r.origin?.url && r.origin.page_status === 'ok' && !r.origin.closed_signal) parts.push(link('первоисточник', stripTracking(r.origin.url)));
  if (!contacts.length && r.response_route === 'page') parts.push('через страницу вакансии');
  if (letterNo) parts.push(`[письмо ↓${letterNo}](#${letterAnchor(letterNo)})`);
  if (r.seen_before) parts.push(cell('👁 уже встречалась'));
  if (r.company_applications?.length) parts.push(cell(`уже откликались в эту компанию: ${r.company_applications.map(a => describe({ title: a.title, status: a.status, applied_on: a.date })).join('; ')}`));
  if (r.evaluation.decision === 'needs_review') parts.push(cell(`⚠️ проверить: ${r.evaluation.review_reasons.map(c => reasonOf(r, c)).join('; ')}`));
  if (r.evaluation.assessment_summary) parts.push(cell(r.evaluation.assessment_summary));
  return parts.length ? parts.join(' · ') : 'маршрут отклика не определён';
}

const renderLetter = ({ n, r, text }) => [
  `<a id="${letterAnchor(n)}"></a>`,
  `### ${n}. ${cell(r.company)} — ${link(r.title || '(без заголовка)', linkOf(r))}`,
  '',
  escapeText(text.trim()).replace(/^([ \t]*)(#{1,6}|[-+]) /gm, '$1\\$2 '),
].join('\n');

const dateParts = (now, timeZone) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'numeric', year: 'numeric' }).formatToParts(now).map(x => [x.type, x.value]));
  return { day: +p.day, month: +p.month, year: +p.year };
};

// inputs: { filtered, ledger, applyResults?, profile, now }. All are validated here (handoff).
export function buildReportModel({ filtered, ledger, applyResults = [], profile, now }) {
  assertValid('filtered', filtered);
  assertValid('sources-ledger', ledger);
  assertValid('apply-results', applyResults);
  const ids = new Map(filtered.results.map(r => [r.opportunity_id, r]));
  if (ids.size !== filtered.results.length || filtered.summary.total !== ids.size ||
    ['pass', 'block', 'needs_review'].some(d => filtered.summary[d] !== filtered.results.filter(r => r.evaluation.decision === d).length)) {
    throw new Error('inconsistent filtered results or summary');
  }
  const unknown = applyResults.filter(a => !ids.has(a.opportunity_id)).map(a => a.opportunity_id);
  if (unknown.length) throw new Error(`apply_results: unknown opportunity_id ${unknown.join(', ')}`);
  if (new Set(applyResults.map(a => a.opportunity_id)).size !== applyResults.length) throw new Error('duplicate opportunity_id in apply_results');
  for (const a of applyResults) {
    const r = ids.get(a.opportunity_id);
    if (r.evaluation.decision === 'block') throw new Error('draft for blocked vacancy');
    if (a.draft_hash !== r.draft_hash) throw new Error('stale draft for ' + a.opportunity_id);
  }
  const drafts = new Map(applyResults.filter(a => a.cover_letter_draft?.trim()).map(a => [a.opportunity_id, a.cover_letter_draft]));

  const newSources = new Set(ledger.sources.filter(s => s.new_platform).map(s => s.source_id));
  const visible = filtered.results.filter(r => r.evaluation.decision !== 'block');
  const blocked = filtered.results.filter(r => r.evaluation.decision === 'block');
  const hiddenReason = r => r.evaluation.criteria.find(c => c.result === 'block' && HIDDEN_BLOCK_REASONS.includes(c.reason_code))?.reason_code
    || (HIDDEN_BLOCK_REASONS.includes(r.evaluation.blocked_reason) ? r.evaluation.blocked_reason : null);
  const manual = visible.filter(r => !newSources.has(r.source_id)).sort(byFit);
  const newPlatformResults = visible.filter(r => newSources.has(r.source_id)).sort(byFit);
  const letters = [...manual, ...newPlatformResults].filter(r => drafts.has(r.opportunity_id))
    .map((r, i) => ({ n: i + 1, r, text: drafts.get(r.opportunity_id) }));

  return {
    now, profile,
    sources: ledger.sources,
    manualActions: ledger.manual_actions || [],
    manual,
    newPlatformResults,
    blockedShown: blocked.filter(r => !hiddenReason(r)),
    blockedHidden: blocked.filter(hiddenReason).map(r => ({ ...r, hidden_reason: hiddenReason(r) })),
    letters,
    letterNo: new Map(letters.map(l => [l.r.opportunity_id, l.n])),
    total: filtered.results.length,
    summary: filtered.summary,
  };
}

export function renderReport(m) {
  const { day, month, year } = dateParts(m.now, setting(m.profile, 'timezone'));
  const { pass, needs_review: check, block } = m.summary, waiting = pass + check;
  const hiddenCounts = m.blockedHidden.reduce((acc, r) => ({ ...acc, [r.hidden_reason]: (acc[r.hidden_reason] || 0) + 1 }), {});

  const sourceLine = s => `- ${link(s.name, s.url)} — ${STATUS_RU[s.status]}${s.found != null ? `, найдено ${s.found}` : ''}${s.reason ? ` (${cell(s.reason)})` : ''}`;
  const todo = [
    ...m.manualActions.map(a => (a.url ? link(a.text, a.url) : cell(a.text))),
    ...m.sources.filter(s => ['unavailable', 'not_checked', 'partial', 'unsupported'].includes(s.status)).map(s => `Проверить вручную ${link(s.name, s.url)}: ${STATUS_RU[s.status]}${s.reason ? ` — ${cell(s.reason)}` : ''}`),
  ];

  const blockedRows = m.blockedShown.map(r => [cell(platformOf(r)), cell(r.company), link(r.title || '(без заголовка)', linkOf(r)), cell(reasonOf(r, r.evaluation.blocked_reason))]);
  const hiddenNote = Object.keys(hiddenCounts).length ? `Не показаны: ${Object.entries(hiddenCounts).map(([k, n]) => `${labelOf(k)} — ${n}`).join(', ')}.` : null;

  const values = {
    date_long: `${day} ${MONTHS[month - 1]}`,
    date_line: [`${String(day).padStart(2, '0')}.${String(month).padStart(2, '0')}.${year}`, m.profile.name && cell(m.profile.name)].filter(Boolean).join(' · '),
    summary: [
      `0 авто-откликов, 0 TG-сообщений, ${waiting} ${plural(waiting, 'вакансия ждёт', 'вакансии ждут', 'вакансий ждут')} вашего решения`,
      `Найдено: ${m.total} · подходят: ${pass} · на проверку: ${check} · скрыто: ${block}. Ничего не отправлено.`,
    ].join('\n\n'),
    sources: m.sources.length ? m.sources.map(sourceLine).join('\n') : '—',
    auto_count: 0, auto: 'Нет вакансий',
    tg_count: 0, tg: 'Нет вакансий',
    manual_count: m.manual.length,
    manual: table(['Платформа', 'Компания', 'Должность', 'Как откликнуться', 'Свежесть'],
      m.manual.map(r => [cell(platformOf(r)), cell(r.company), link(r.title || '(без заголовка)', linkOf(r)), howToApply(r, m.letterNo.get(r.opportunity_id)), cell(freshnessCell(r))])) || 'Нет вакансий',
    letters_count: m.letters.length,
    letters: m.letters.length ? m.letters.map(renderLetter).join('\n\n') : 'Нет черновиков',
    blocked_count: m.blockedShown.length,
    blocked: [table(['Платформа', 'Компания', 'Должность', 'Причина'], blockedRows) || 'Нет вакансий', hiddenNote].filter(Boolean).join('\n\n'),
    new_platform_results: table(['Платформа', 'Вакансия (ссылка)', 'Компания', 'Статус/Действие'],
      m.newPlatformResults.map(r => [cell(platformOf(r)), link(r.title || '(без заголовка)', linkOf(r)), cell(r.company), howToApply(r, m.letterNo.get(r.opportunity_id))])) || 'Нет вакансий',
    todo: todo.length ? todo.map((t, i) => `${i + 1}. ${t}`).join('\n') : '—',
    new_platforms: table(['Платформа', 'URL', 'Найдено вакансий', 'Добавлена в профиль?'],
      m.sources.filter(s => s.new_platform).map(s => [cell(s.name), s.url ? link(s.url, s.url) : '—', cell(s.found ?? '—'), s.added_to_profile ? 'да' : 'нет'])) || '—',
  };
  return readFileSync(TEMPLATE_URL, 'utf8').replace(/\{\{(\w+)\}\}/g, (_, k) => String(values[k]));
}

// Structural self-check of the rendered Markdown against the model. Returns a list of problems.
export function checkReport(md, m) {
  const problems = [];
  const headings = [...md.matchAll(/^## (.+?)(?: \[(\d+)\])?$/gm)].map(x => ({ name: x[1], count: x[2] == null ? null : +x[2], at: x.index }));
  if (JSON.stringify(headings.map(h => h.name)) !== JSON.stringify(SECTIONS)) problems.push(`sections order: ${headings.map(h => h.name).join(' / ')}`);
  headings.forEach((h, i) => {
    const body = md.slice(h.at, headings[i + 1]?.at ?? md.length).split('\n').slice(1).join('\n').trim();
    if (!body) problems.push(`empty section "${h.name}"`);
    const items = h.name === 'Черновики писем'
      ? body.split('\n').filter(l => /^### /.test(l)).length
      : Math.max(0, body.split('\n').filter(l => /^\| /.test(l)).length - 1);
    if (h.count != null && h.count !== items) problems.push(`count mismatch in "${h.name}": heading ${h.count}, rows ${items}`);
  });
  if (headings[0]?.count !== 0 || headings[1]?.count !== 0) problems.push('Stage 1: auto-apply and TG-sent must be 0');
  for (const [, url] of md.matchAll(/\]\(([^)]*)\)/g)) {
    if (/^#letter-\d+$/.test(url)) {
      if (!md.includes(`<a id="${url.slice(1)}"></a>`)) problems.push(`letter anchor without target: ${url}`);
    } else if (!/^https:\/\/\S+$/.test(url)) problems.push(`non-https or malformed link: ${url}`);
  }
  for (const r of [...m.manual, ...m.newPlatformResults]) {
    const url = linkOf(r);
    if (!url) problems.push(`no link for ${r.opportunity_id}`);
    else if (r.source_kind === 'telegram' && !/^https:\/\/t\.me\/[^/]+\/\d+/.test(url)) problems.push(`Telegram row without message link: ${r.opportunity_id}`);
  }
  const listed = [...m.manual, ...m.newPlatformResults, ...m.blockedShown, ...m.blockedHidden].map(r => r.opportunity_id);
  if (new Set(listed).size !== listed.length) problems.push('an opportunity appears in more than one section');
  if (listed.length !== m.total) problems.push(`accounted ${listed.length} of ${m.total} opportunities`);
  return problems;
}

export class ReportError extends Error {
  constructor(problems) { super(`report self-check failed: ${problems.join('; ')}`); this.name = 'ReportError'; this.problems = problems; }
}

// The order of visible vacancies: suitable ones first, then the most complete and the best fitting.
// The score of a vacancy that was not opened rests on a title and a place, so it never stands above the ones that were read.
const unread = r => Number(r.evaluation.review_reasons.includes('description-missing'));
const READINESS = { ready: 0, needs_info: 1, needs_review: 2 };
export const byFit = (a, b) => (a.evaluation.decision === b.evaluation.decision ? 0 : a.evaluation.decision === 'pass' ? -1 : 1)
  || (READINESS[a.ranking?.readiness] ?? 3) - (READINESS[b.ranking?.readiness] ?? 3)
  || unread(a) - unread(b)
  || (b.ranking?.fit_score ?? -1) - (a.ranking?.fit_score ?? -1)
  || Number(a.seen_before) - Number(b.seen_before);

export function generateReport(inputs) {
  const model = buildReportModel(inputs);
  const md = renderReport(model);
  const problems = checkReport(md, model);
  if (problems.length) throw new ReportError(problems);
  return { markdown: md, stats: { manual: model.manual.length, new_platform_results: model.newPlatformResults.length, blocked_shown: model.blockedShown.length, blocked_hidden: model.blockedHidden.length, sent: 0 } };
}
