// Synthetic pages that keep the markup the collectors rely on. Structure checked against live pages on 2026-12-15.
const esc = s => s.replace(/&/g, '&amp;').replace(/"/g, '&#34;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Interface texts that are present on every hh.ru page, open vacancies included.
const HH_TEXTS = '{"vacancy.view.archived.title":"Вакансия в архиве","captcha.title":"Подтвердите, что вы не робот"}';

export const hhCard = (id, over = {}) => ({
  vacancyId: id, name: 'Frontend-разработчик (Vue)', company: { name: 'ООО Пример', visibleName: 'Пример' }, area: { name: 'Москва' },
  compensation: { from: 150000, to: 200000, currencyCode: 'RUR', gross: false, mode: 'MONTH' },
  publicationTime: { $: '2026-12-14T10:00:00.000+03:00' }, workExperience: 'between1And3',
  workFormats: [{ workFormatsElement: ['REMOTE'] }], closedForApplicants: false, ...over,
});
export const hhSearch = (cards, { next = false } = {}) =>
  `<html><template id="HH-Lux-InitialState">${esc(JSON.stringify({ vacancySearchResult: { vacancies: cards, totalResults: cards.length, paging: next ? { next: { page: 1, disabled: false } } : null } }))}</template></html>`;
export const hhVacancy = (description, { archived = false, skills = [] } = {}) =>
  `<html><script>window.globalVars = {"analyticsParams": {"archived": "${archived}"}}</script>
  <script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', title: 'x', description })}</script>
  ${skills.map(s => `<li class="a" data-qa="skills-element"><div><div class="b">${s}</div></div></li>`).join('')}
  <template id="HH-Lux-InitialState">${esc(HH_TEXTS)}</template></html>`;

export const habrCard = (id, over = {}) => ({
  id, title: 'Frontend разработчик', remoteWork: true, qualification: 'Middle', publishedDate: { date: '2026-12-14T10:00:00+03:00' },
  company: { title: 'Пример' }, salary: { from: 150000, to: null, currency: 'rur' }, divisions: [{ title: 'Фронтенд-разработчик' }],
  skills: [{ title: 'Vue.js' }], locations: null, archived: false, ...over,
});
const habrPage = state => `<html><script type="application/json" data-ssr-state="true">${JSON.stringify(state)}</script></html>`;
export const habrSearch = (list, { page = 1, pages = 1 } = {}) => habrPage({ vacancies: { list, meta: { currentPage: page, totalPages: pages } } });
export const habrVacancy = (id, description, over = {}) => habrPage({ vacancy: { ...habrCard(id), description, ...over } });

export const himalayasJob = (slug, over = {}) => ({
  title: 'Frontend Developer', companyName: 'Example', guid: `https://himalayas.app/companies/example/jobs/${slug}`,
  minSalary: null, maxSalary: null, currency: null, salaryPeriod: 'annual', seniority: ['Mid-level'], locationRestrictions: [],
  description: '<p>We build a <b>Vue</b> app.</p>', pubDate: Date.parse('2026-12-10T00:00:00Z') / 1000, ...over,
});
export const himalayasSearch = (jobs, { offset = 0, total = jobs.length } = {}) => JSON.stringify({ offset, limit: 20, totalCount: total, jobs });

export const telegramPost = (id, html, { channel = 'forfrontend', date = '2026-12-10T10:00:00+00:00', forwarded = false } = {}) => `
<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="${channel}/${id}">
${forwarded ? '<div class="tgme_widget_message_forwarded_from">x</div>' : ''}
${html == null ? '' : `<div class="tgme_widget_message_text js-message_text" dir="auto">${html}</div>`}
<a class="tgme_widget_message_date" href="https://t.me/${channel}/${id}"><time datetime="${date}">10:00</time></a></div></div>`;
export const telegramChannel = (posts, { before = null } = {}) =>
  `<html><section class="tgme_channel_history">${before ? `<a data-before="${before}"></a>` : ''}${posts.join('')}</section></html>`;
