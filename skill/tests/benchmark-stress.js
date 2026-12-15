// Optional worst-case and history benchmarks. Each workload runs in a fresh process.
import { mkdtempSync, appendFileSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { dedupVacancies } from '../scripts/dedup.js';
import { normalizeVacancy } from '../scripts/normalize.js';
import { replaceRunRecords } from '../scripts/storage.js';

const now = new Date('2026-12-10T12:00Z');
const vacancy = i => normalizeVacancy({ platform: 'hh', company: 'Studio', title: 'Analyst ' + i,
  url: 'https://hh.ru/vacancy/' + i, published_at: '2026-12-09',
  full_description: 'Design REST API services, develop contracts, review documentation. '.repeat(10),
}, { now });

if (process.argv[2] === 'company') {
  const data = Array.from({ length: 500 }, (_, i) => vacancy(i + 1));
  const times = [];
  for (let i = 0; i < 4; i++) {
    const start = performance.now();
    const { opportunities } = dedupVacancies(data);
    if (opportunities.length !== data.length) throw new Error('lost records');
    if (i) times.push(performance.now() - start);
  }
  console.log('500 records, one employer:', times.sort((a, b) => a - b)[1].toFixed(1), 'ms');
} else if (process.argv[2] === 'history') {
  const dir = mkdtempSync(join(tmpdir(), 'jss-bench-'));
  const path = join(dir, 'vacancies.jsonl');
  try {
    const batch = Array.from({ length: 500 }, (_, i) => JSON.stringify({ type: 'observation', run_id: 'old', vacancy: vacancy(i + 1) }) + '\n').join('');
    for (let i = 0; i < 50; i++) appendFileSync(path, batch);
    const start = performance.now();
    const before = statSync(path).size;
    replaceRunRecords(path, 'new', [{ run_id: 'new', type: 'decision' }]);
    if (statSync(path).size <= before) throw new Error('lost history');
    console.log('25000 observations,', (before / 2 ** 20).toFixed(1), 'MiB, rewrite:', (performance.now() - start).toFixed(1),
      'ms, peak RSS:', (process.resourceUsage().maxRSS / 1024).toFixed(1), 'MiB');
  } finally { rmSync(dir, { recursive: true }); }
} else throw new Error('expected company or history');
