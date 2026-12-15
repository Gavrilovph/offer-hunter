// Himalayas: the public jobs API. Its job pages are closed to automated traffic and are never opened.
import { groupQueries, isoOrNull, runWalks, spellings, titleMatcher } from './common.js';
import { htmlToText, unescapeHtml } from './html.js';
import { PageError } from './http.js';

const API = 'https://himalayas.app/jobs/api/search';
const PAGE_SIZE = 20, LISTED_COUNTRIES = 5;
const LEVEL = { 'Entry-level': 'junior', 'Mid-level': 'mid', Senior: 'senior', Manager: 'lead', Director: 'lead', Executive: 'lead' };
const ORDER = ['junior', 'mid', 'senior', 'lead'];
const PERIOD = { annual: 'year', monthly: 'month', daily: 'day', hourly: 'hour' };

const place = countries => !countries.length ? 'Весь мир'
  : countries.length <= LISTED_COUNTRIES ? countries.join(', ') : `Страны по списку: ${countries.length}`;

function toRecord(job, now) {
  const countries = job.locationRestrictions || [];
  const levels = (job.seniority || []).map(s => LEVEL[s]).filter(Boolean).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  const paid = job.minSalary != null || job.maxSalary != null;
  const description = htmlToText(job.description);
  return {
    platform: 'himalayas.app', source_vacancy_id: new URL(job.guid).pathname.replace(/^\/companies\//, ''), url: job.guid,
    title: unescapeHtml(job.title), company: job.companyName ?? null,
    location: place(countries), countries, work_format: 'remote',
    salary_min: job.minSalary ?? null, salary_max: job.maxSalary ?? null, salary_currency: paid ? job.currency ?? null : null,
    salary_period: paid ? PERIOD[job.salaryPeriod] ?? null : null,
    // A range («Mid-level, Senior») is open to its lower level.
    seniority: levels[0] ?? null,
    published_at: isoOrNull(job.pubDate), full_description: description || null,
    page_status: 'ok', verified_at: now.toISOString(), enrichment_attempted: true, response_route: 'page',
  };
}

export const parseSearch = now => body => {
  const { jobs, totalCount, offset } = JSON.parse(body);
  if (!Array.isArray(jobs)) return null;
  return { records: jobs.map(j => toRecord(j, now)), more: offset + jobs.length < totalCount && jobs.length === PAGE_SIZE };
};

export function search({ queries }, { client, profile, now, rules }) {
  const suits = titleMatcher(queries);
  // Vacancies open to the countries where the user may work, worldwide ones included.
  const countries = profile.work_permit_countries?.length ? profile.work_permit_countries : [null];
  const walks = groupQueries(queries).flatMap(group => countries.map(country => ({
    queries: group.queries, ordered: false,
    async read(page, since) {
      const query = new URLSearchParams({ q: spellings(group.term)[0], sort: 'recent', page: String(page + 1), ...(country ? { country } : {}) });
      const found = await client.get(`${API}?${query}`, parseSearch(now));
      if (!found) throw new PageError('поиск недоступен');
      return {
        more: found.more,
        items: found.records.map(r => ({ id: r.source_vacancy_id, record: suits(r.title) ? r : null, mark: r.published_at, old: r.published_at != null && r.published_at < since })),
      };
    },
  })));
  return runWalks(walks, rules.search_pages_per_query);
}
