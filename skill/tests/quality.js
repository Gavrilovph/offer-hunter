// Offline replay. An optional path points to a trusted export of c61e9f4.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { evaluate } from '../scripts/filter.js';
import { SEARCH_CASES } from './fixtures/search-cases.js';
import { inputFor, now, sample } from './fixtures/replay.js';

const decisions = ['pass', 'needs_review', 'block'];
function summary(actual) {
  const matrix = {};
  for (const expected of decisions) {
    const row = matrix[expected] = { pass: 0, needs_review: 0, block: 0 };
    SEARCH_CASES.forEach((tc, i) => {
      if (tc.expected === expected) row[actual[i]]++;
    });
  }
  const suitable = SEARCH_CASES.filter(tc => tc.expected === 'pass').length;
  const passed = actual.filter(d => d === 'pass').length;
  return {
    matrix,
    exact: actual.filter((d, i) => d === SEARCH_CASES[i].expected).length,
    total: actual.length,
    retained: (suitable - matrix.pass.block) / suitable,
    precision: passed ? matrix.pass.pass / passed : null,
    differences: actual.flatMap((d, i) => d === SEARCH_CASES[i].expected ? [] : [{ case: i + 1, actual: d }]),
  };
}

if (process.argv[2]) {
  const source = file => import(pathToFileURL(resolve(process.argv[2], 'scripts', file)));
  const { normalizeVacancy } = await source('normalize.js');
  const { dedupVacancies } = await source('dedup.js');
  const legacy = await source('filter.js');
  console.log('Baseline', summary(SEARCH_CASES.map(tc => {
    const { p, vacancy } = inputFor(tc);
    const v = normalizeVacancy(vacancy, { now });
    return legacy.evaluate(dedupVacancies([v], p.history).opportunities[0], p, now).decision;
  })));
}
const current = summary(SEARCH_CASES.map(tc => {
  const { o, p, a } = sample(tc);
  return evaluate(o, p, now, a).decision;
}));
console.log('Supplied assessments', current);
if (current.differences.length) process.exitCode = 1;
