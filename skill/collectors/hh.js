// hh.ru: public search and vacancy pages, no account.
import { groupQueries, isoOrNull, runWalks, spellings } from './common.js';
import { htmlToText, jobPosting, unescapeHtml } from './html.js';
import { PageError } from './http.js';

const SEARCH = 'https://hh.ru/search/vacancy';
const DAY = 864e5, MAX_PERIOD_DAYS = 30;
// Region ids from https://api.hh.ru/areas. An office city without an id here is reported, not skipped.
const AREAS = { ереван: 13, yerevan: 13, армения: 13, armenia: 13 };
const EXPERIENCE_YEARS = { noExperience: 0, between1And3: 1, between3And6: 3, moreThan6: 6 };
const PERIOD = { MONTH: 'month', HOUR: 'hour', SHIFT: 'day', FLY_IN_FLY_OUT: null, SERVICE: 'project' };
const OFFICE_FORMATS = { hybrid: 'HYBRID', office: 'ON_SITE' };

// Several formats on hh.ru are options to choose from, so a remote option makes the vacancy remote.
function formatOf(v) {
  const formats = (v.workFormats || []).flatMap(f => f.workFormatsElement || []);
  return formats.includes('REMOTE') ? 'remote' : formats.includes('HYBRID') ? 'hybrid' : formats.includes('ON_SITE') ? 'office' : null;
}

function toRecord(v) {
  const pay = v.compensation?.noCompensation ? null : v.compensation;
  const id = String(v.vacancyId);
  return {
    platform: 'hh.ru', source_vacancy_id: id, url: 'https://hh.ru/vacancy/' + id,
    title: v.name, company: v.company?.visibleName || v.company?.name || null,
    location: v.area?.name ?? null, work_format: formatOf(v),
    salary_min: pay?.from ?? null, salary_max: pay?.to ?? null, salary_currency: pay?.currencyCode ?? null,
    salary_period: PERIOD[pay?.mode] ?? null, salary_gross: pay?.gross ?? null,
    experience_years_required: EXPERIENCE_YEARS[v.workExperience] ?? null,
    published_at: isoOrNull(v.publicationTime?.$), closed: v.closedForApplicants === true || null,
    response_route: 'page',
  };
}

export function parseSearch(html) {
  const state = /<template[^>]*id="HH-Lux-InitialState"[^>]*>([\s\S]*?)<\/template>/.exec(html);
  const result = state && JSON.parse(unescapeHtml(state[1])).vacancySearchResult;
  if (!Array.isArray(result?.vacancies)) return null;
  return { records: result.vacancies.map(toRecord), more: !!result.paging?.next && !result.paging.next.disabled };
}

// Remote vacancies anywhere, office and hybrid ones only in the cities the user named.
function scopes({ work_format = [], office_locations = [] }) {
  const office = work_format.filter(f => OFFICE_FORMATS[f]);
  if (!work_format.length || (office.length && !office_locations.length)) return [{ formats: work_format.map(f => OFFICE_FORMATS[f] || 'REMOTE') }];
  const cities = new Map(office.length ? office_locations.map(c => [AREAS[c.toLowerCase()] ?? c, c]) : []);
  return [
    ...(work_format.includes('remote') ? [{ formats: ['REMOTE'] }] : []),
    ...[...cities].map(([area, city]) => ({ formats: office.map(f => OFFICE_FORMATS[f]), area, city })),
  ];
}

export function searchUrl(terms, { formats = [], area }, since, now, page) {
  const days = Math.min(MAX_PERIOD_DAYS, Math.max(1, Math.ceil((now - new Date(since)) / DAY)));
  const names = [...new Set(terms.flatMap(spellings))].map(t => (/^[\p{L}\p{N}]+$/u.test(t) ? t : `"${t.replace(/"/g, ' ')}"`));
  const query = new URLSearchParams({ text: `NAME:(${names.join(' OR ')})`, order_by: 'publication_time', search_period: String(days), page: String(page) });
  for (const f of formats) query.append('work_format', f);
  if (area) query.set('area', String(area));
  return `${SEARCH}?${query}`;
}

export function search({ queries }, { client, profile, now, rules }) {
  const terms = groupQueries(queries).map(g => g.term);
  const walks = scopes(profile).map(scope => ({
    queries,
    async read(page, since) {
      if (scope.city && typeof scope.area !== 'number') throw new PageError(`не знаю код региона hh.ru для города «${scope.city}»`);
      const found = await client.get(searchUrl(terms, scope, since, now, page), parseSearch);
      if (!found) throw new PageError('страница поиска не найдена');
      return { more: found.more, items: found.records.map(record => ({ record, mark: record.published_at, old: false })) };
    },
  }));
  return runWalks(walks, rules.search_pages_per_query);
}

export function parseVacancy(html) {
  const posting = jobPosting(html);
  // Every page carries the interface texts about archived vacancies, so only the page's own flag counts.
  if (/"archived":\s*"true"/.test(html)) return { page_status: 'ok', closed: true, text: '' };
  const body = posting && htmlToText(posting.description);
  if (!body) return null;
  const skills = [...html.matchAll(/data-qa="skills-element"[^>]*>([\s\S]*?)<\/li>/g)].map(m => htmlToText(m[1])).filter(Boolean);
  return { page_status: 'ok', text: skills.length ? `${body}\n\nКлючевые навыки: ${skills.join(', ')}` : body, response_route: 'page' };
}

export const details = async (url, { client }) => await client.get(url, parseVacancy, 'details') || { page_status: 'not_found' };
