// LinkedIn: no requests from here. Claude opens the links below in the built-in browser, where the user is signed in,
// and passes what it has read. This module builds the links and turns the cards and pages into vacancies.
import { closedMarker, norm } from '../scripts/text.js';
import { mentionsAny, titleMatcher } from './common.js';

const SITE = 'https://www.linkedin.com/jobs';
export const PAGE_SIZE = 25;
// Parameters of LinkedIn's own search page: the regions as the page names them and the «Remote» filter.
// The site replaces a region it does not accept with the last one the user looked at, so every page reports its region back.
// These are the regions of a profile without `linkedin_regions`.
const GEO = { EMEA: { id: '91000007', name: 'EMEA', remote: true }, AM: { id: '103030111', name: 'Armenia', remote: false } };
const regionsOf = p => p.linkedin_regions?.length ? p.linkedin_regions
  : [GEO.EMEA, ...(p.office_locations?.length ? p.work_permit_countries || [] : []).map(c => GEO[c]).filter(Boolean)];
const REMOTE = 'f_SA_id_225001:272001';
// The search reads descriptions, so it finds neighbouring titles too. They count only for the profession they belong to.
const FRONTEND = /front[- ]?end|фронт[- ]?[еэ]нд/i;
const FRONTEND_TITLES = ['javascript', 'typescript', 'web developer', 'web engineer', 'ui developer', 'ui engineer'].map(key => ({ key }));
const relatedTitles = queries => (queries.some(q => FRONTEND.test(q.key)) ? FRONTEND_TITLES : []);

export const jobUrl = id => `${SITE}/view/${id}/`;

const searchUrl = (params, page) => `${SITE}/search-results/?${new URLSearchParams({ ...params, sortBy: 'DD', ...(page ? { start: String(page * PAGE_SIZE) } : {}) })}`;

// LinkedIn vacancies are mostly in English, so a Russian title would find almost nothing.
const firstEnglish = terms => terms.find(t => t && /[a-z]/i.test(t) && !/[а-яё]/i.test(t));

// In a remote region: remote jobs by the role and by the main stack. In the others: every job of the profession.
// The stack alone brings mostly senior and full-stack jobs, the role brings the ordinary ones.
export function searchLinks(profile, { pages }) {
  const period = { f_TPR: `r${(profile.max_vacancy_age_days ?? 7) * 86400}` };
  const keyword = firstEnglish(profile.keywords || []);
  const role = firstEnglish([profile.job_title, ...(profile.role_aliases || [])]) ?? keyword;
  if (!role) throw new Error('LinkedIn needs a job title in English: ask the user for it and add it to role_aliases');
  const remote = [...new Set([role, profile.core_stack?.[0]].filter(Boolean))];
  return regionsOf(profile).flatMap(geo => geo.remote
    ? remote.map(keywords => ({ keywords, geo, filter: { f_SAL: REMOTE } }))
    : [{ keywords: keyword ?? role, geo, filter: {} }]).map(({ keywords, geo, filter }) => ({
    keywords, region: geo.name, pages: Array.from({ length: pages }, (_, i) => searchUrl({ keywords, geoId: geo.id, ...period, ...filter }, i)),
  }));
}

const AGE = /^(?:posted\s+|reposted\s+)?(\d+)\s+(minute|hour|day|week|month)s?\s+ago$/i;
const UNIT = { minute: 6e4, hour: 36e5, day: 864e5, week: 7 * 864e5, month: 30 * 864e5 };
function publishedAt(parts, now) {
  const m = parts.map(p => AGE.exec(p.trim())).find(Boolean);
  return m ? new Date(now - Number(m[1]) * UNIT[m[2].toLowerCase()]).toISOString() : null;
}

// «80K EUR/yr - 110K EUR/yr», «4,000 EUR/month», «$65/hr - $120/hr»
const AMOUNT = /([$€£]?)([\d.,]+)(K?)(?:\s+([A-Z]{3}))?\/(yr|month|hr)\b/g;
const SIGN = { $: 'USD', '€': 'EUR', '£': 'GBP' }, PERIOD = { yr: 'year', month: 'month', hr: 'hour' };
function salary(parts) {
  const found = parts.map(p => [...p.matchAll(AMOUNT)]).find(m => m.length);
  const [, sign, , , code, period] = found?.[0] || [];
  if (!found || !(code || SIGN[sign])) return {};
  const [min, max] = found.map(([, , n, k]) => Number(n.replace(/,/g, '')) * (k ? 1000 : 1));
  return { salary_min: min, salary_max: max ?? null, salary_currency: code || SIGN[sign], salary_period: PERIOD[period] };
}

const FORMAT = { remote: 'remote', hybrid: 'hybrid', 'on-site': 'office' };

// A card is { id, lines }: the title, the company, «City (Remote)», then the date, the salary or a mark of the site.
export function parseCard({ id, lines }, now) {
  if (!/^\d{6,}$/.test(id) || !Array.isArray(lines) || !lines[0]?.trim()) throw new Error(`LinkedIn card "${id}": expected an id and lines`);
  const [title, company, place = '', ...rest] = lines.map(l => l.trim());
  const [, location, format] = /^(.*?)(?:\s*\((Remote|Hybrid|On-site)\))?$/i.exec(place);
  return {
    platform: 'linkedin.com', source_vacancy_id: id, url: jobUrl(id), title, company: company || null, location: location || null,
    work_format: FORMAT[format?.toLowerCase()] ?? null, ...salary(rest), published_at: publishedAt(rest, now), response_route: 'page',
    applied: rest.some(l => /^applied\b/i.test(l)),
  };
}

// pages: [{ region, cards }] as read in the browser -> every vacancy once.
export function parseCards(pages, profile, now) {
  if (!Array.isArray(pages) || !pages.some(p => p.cards?.length)) throw new Error('expected a JSON array of search pages with cards');
  const expected = new Set(searchLinks(profile, { pages: 1 }).map(s => s.region));
  const wrong = pages.find(p => !expected.has(p.region));
  if (wrong) throw new Error(`LinkedIn showed the region "${wrong.region}", expected ${[...expected].join(' or ')}: open the search page again`);
  return [...new Map(pages.flatMap(p => p.cards).map(c => [c.id, parseCard(c, now)])).values()];
}

// Why a card does not reach the filters, or null. An office job elsewhere would only waste an opened page.
export function skipReason(card, queries, profile) {
  if (card.applied) return 'уже откликались на LinkedIn';
  if (!titleMatcher([...queries, ...relatedTitles(queries)])(card.title)) return 'не подошли по заголовку';
  const cities = profile.office_locations || [], anyCity = !cities.length && profile.work_format?.includes(card.work_format);
  if (['hybrid', 'office'].includes(card.work_format) && !anyCity && !mentionsAny(card.location, cities)) return 'офис или гибрид в другом городе';
  return null;
}

// Buttons of the header are not facts about the vacancy.
const BUTTONS = /^(?:easy apply|apply|saved?|show more options)$/i;

// A page is { id, top, text }: the header of the vacancy and «About the job». People on the page are never passed.
export function parsePage({ id, top, text }, now) {
  if (!/^\d{6,}$/.test(id)) throw new Error(`LinkedIn page "${id}": expected an id`);
  if (closedMarker(norm(top))) return { page_status: 'ok', closed: true, text: '' };
  if (!text?.trim()) return { page_status: 'error' };
  const header = (top || '').split('\n').map(l => l.trim()).filter(l => l && !BUTTONS.test(l));
  const published_at = publishedAt(header.flatMap(l => l.split('·')), now);
  // The card does not always name the format, the header does.
  const work_format = header.map(l => FORMAT[l.toLowerCase()]).find(Boolean);
  return { page_status: 'ok', text: [header.join(' · '), text.trim()].filter(Boolean).join('\n\n'), response_route: 'page', ...(published_at ? { published_at } : {}), ...(work_format ? { work_format } : {}) };
}
