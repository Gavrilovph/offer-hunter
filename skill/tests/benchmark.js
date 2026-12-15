// Run separately from the test suite. Median of three warm runs on distinct employers.
import { performance } from 'node:perf_hooks';
import { dedupVacancies } from '../scripts/dedup.js';
import { normalizeVacancy } from '../scripts/normalize.js';

const now = new Date('2026-12-10T12:00Z');
for (const size of [250, 500, 1000, 5000]) {
  const data = Array.from({ length: size }, (_, i) => normalizeVacancy({
    platform: 'hh.ru', title: 'Analyst', company: 'Unique ' + i, url: 'https://hh.ru/vacancy/' + (i + 1),
    published_at: '2026-12-09', page_status: 'ok',
    full_description: 'We build systems for the users with a team of data scientists and develop roadmaps for the next year.',
  }, { now }));
  const times = [];
  for (let t = 0; t < 4; t++) {
    const start = performance.now();
    const { opportunities } = dedupVacancies(data);
    if (opportunities.length !== size) throw new Error('lost records');
    if (t) times.push(performance.now() - start);
  }
  console.log(size, times.sort((a, b) => a - b)[1].toFixed(1), 'ms');
}
