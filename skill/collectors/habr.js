// Habr Career: public search and vacancy pages, no account.
import { groupQueries, isoOrNull, runWalks, spellings, titleMatcher } from './common.js';
import { htmlToText } from './html.js';
import { PageError } from './http.js';

const SITE = 'https://career.habr.com';
const LEVEL = { Intern: 'intern', Junior: 'junior', Middle: 'mid', Senior: 'senior', Lead: 'lead' };

function pageState(html) {
  const state = /<script[^>]*data-ssr-state[^>]*>([\s\S]*?)<\/script>/.exec(html);
  return state && JSON.parse(state[1]);
}

function toRecord(v) {
  const cities = (v.locations || []).map(l => l.title);
  return {
    platform: 'career.habr.com', source_vacancy_id: String(v.id), url: SITE + '/vacancies/' + v.id,
    title: v.title, company: v.company?.title ?? null,
    location: cities.join(', ') || null,
    // The card has only a «remote» mark. Without it and with a city the job is tied to that city.
    work_format: v.remoteWork ? 'remote' : cities.length ? 'office' : null,
    salary_min: v.salary?.from ?? null, salary_max: v.salary?.to ?? null, salary_currency: v.salary?.currency ?? null,
    salary_period: v.salary?.from != null || v.salary?.to != null ? 'month' : null,
    seniority: LEVEL[v.qualification] ?? null,
    published_at: isoOrNull(v.publishedDate?.date), closed: v.archived === true || null,
    description_snippet: (v.skills || []).map(s => s.title).join(', ') || null,
    response_route: 'page',
  };
}

export function parseSearch(html) {
  const found = pageState(html)?.vacancies;
  if (!Array.isArray(found?.list)) return null;
  return {
    items: found.list.map(v => ({ record: toRecord(v), fields: (v.divisions || []).map(d => d.title) })),
    more: found.meta.currentPage < found.meta.totalPages,
  };
}

export function search({ queries }, { client, rules }) {
  const suits = titleMatcher(queries);
  const walks = groupQueries(queries).map(group => ({
    queries: group.queries,
    async read(page, since) {
      const query = new URLSearchParams({ q: spellings(group.term)[0], sort: 'date', type: 'all', page: String(page + 1) });
      const found = await client.get(`${SITE}/vacancies?${query}`, parseSearch);
      if (!found) throw new PageError('страница поиска не найдена');
      return {
        more: found.more,
        items: found.items.map(({ record, fields }) => ({
          id: record.source_vacancy_id,
          record: [record.title, ...fields].some(suits) ? record : null,
          mark: record.published_at, old: record.published_at != null && record.published_at < since,
        })),
      };
    },
  }));
  return runWalks(walks, rules.search_pages_per_query);
}

export function parseVacancy(html) {
  const v = pageState(html)?.vacancy;
  if (!v?.id) return null;
  if (v.archived) return { page_status: 'ok', closed: true, text: '' };
  const body = htmlToText(v.description);
  if (!body) return null;
  const skills = (v.skills || []).map(s => s.title);
  return { page_status: 'ok', text: skills.length ? `${body}\n\nТребуемые навыки: ${skills.join(', ')}` : body, response_route: 'page' };
}

export const details = async (url, { client }) => await client.get(url, parseVacancy, 'details') || { page_status: 'not_found' };
