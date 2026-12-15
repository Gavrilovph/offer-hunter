#!/usr/bin/env node
// Hands vacancies to the assessment in small batches and checks every answer before saving it. Offline.
// node scripts/assess.js <run_dir> next           the next vacancies without an assessment
// node scripts/assess.js <run_dir> save           a JSON array of assessments on stdin, with `revision` instead of `input_hash`
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quoteVerified, verifyAssessment } from './assessment.js';
import { docsOf } from './filter.js';
import { pageUrl } from './normalize.js';
import { FILES, loadProfile } from './pipeline.js';
import { readJson, writeJson } from './storage.js';
import { assertValid } from './validate.js';

// A batch has to fit into one command output, so it is limited by size. One long vacancy is still returned whole.
const REVISION = 12, BATCH_CHARS = 20000;
const RULE_FIELDS = ['job_title', 'role_aliases', 'experience_level', 'experience_years', 'core_stack', 'user_blockers_tech', 'semantic_rules', 'excluded_duties', 'vacancy_languages', 'english_level', 'work_format', 'office_locations', 'work_permit_countries', 'skills'];

const fileOf = dir => join(dir, FILES.assessments);
const saved = dir => (existsSync(fileOf(dir)) ? assertValid('assessments', readJson(fileOf(dir))).assessments : []);
const opportunitiesOf = dir => readJson(join(dir, FILES.opportunities)).opportunities.filter(o => o.assessment_required);
const isDone = (o, done) => done.some(a => a.opportunity_id === o.opportunity_id && a.input_hash === o.input_hash);

const view = o => ({
  opportunity_id: o.opportunity_id, revision: o.input_hash.slice(0, REVISION), company: o.company, location: o.location, work_format: o.work_format,
  salary: o.salary, experience_years_min: o.requirements?.experience_years_min ?? null, ...(o.seen_before ? { seen_before: true } : {}),
  ...(o.conflicts?.length ? { conflicts: o.conflicts.map(c => c.field) } : {}),
  snapshots: o.snapshots.map(s => ({ snapshot_id: s.snapshot_id || s.id, url: pageUrl(s), title: s.title, text: s.description, ...(s.description ? {} : { snippet: s.description_snippet }) })),
});

export function nextBatch(dir, maxChars = BATCH_CHARS) {
  const profile = loadProfile(dir).profile, done = saved(dir);
  const left = opportunitiesOf(dir).filter(o => !isDone(o, done));
  const vacancies = [];
  for (let size = 0; vacancies.length < left.length; ) {
    const vacancy = view(left[vacancies.length]);
    size += JSON.stringify(vacancy).length;
    if (vacancies.length && size > maxChars) break;
    vacancies.push(vacancy);
  }
  return { left: left.length, profile: Object.fromEntries(RULE_FIELDS.filter(f => profile[f] != null).map(f => [f, profile[f]])), vacancies };
}

// Only answers whose quotes are found in the vacancy are saved. The rest come back with the reason.
export function saveAssessments(dir, answers) {
  const profile = loadProfile(dir).profile, opportunities = new Map(opportunitiesOf(dir).map(o => [o.opportunity_id, o]));
  const problems = [], accepted = new Map();
  for (const { revision, ...answer } of answers) {
    const o = opportunities.get(answer.opportunity_id);
    if (!o || revision !== o.input_hash.slice(0, REVISION)) { problems.push({ opportunity_id: answer.opportunity_id, reason: o ? 'another revision of this vacancy' : 'unknown vacancy' }); continue; }
    const assessment = { ...answer, input_hash: o.input_hash };
    assertValid('assessments', { schema_version: 1, assessments: [assessment] });
    const docs = docsOf(o, profile);
    const { reason } = verifyAssessment(o, profile, docs, assessment);
    if (!reason) { accepted.set(o.opportunity_id, assessment); continue; }
    const missing = assessment.evidence.filter(e => !quoteVerified(docs.find(d => d.id === e.snapshot_id) || {}, e)).map(e => ({ criterion: e.criterion, term: e.term, quote: e.quote }));
    problems.push({ opportunity_id: o.opportunity_id, reason, ...(missing.length ? { not_found: missing } : {}) });
  }
  const kept = saved(dir).filter(a => !accepted.has(a.opportunity_id) && opportunities.get(a.opportunity_id)?.input_hash === a.input_hash);
  const assessments = [...kept, ...accepted.values()];
  writeJson(fileOf(dir), { schema_version: 1, assessments });
  return { saved: accepted.size, problems, left: [...opportunities.values()].filter(o => !isDone(o, assessments)).length };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [dir, command] = process.argv.slice(2);
  if (!dir || !['next', 'save'].includes(command)) {
    console.error('usage: node scripts/assess.js <run_dir> <next | save>');
    process.exit(1);
  }
  try {
    const out = command === 'next' ? nextBatch(resolve(dir)) : saveAssessments(resolve(dir), JSON.parse(readFileSync(0, 'utf8')));
    console.log(JSON.stringify(out));
  } catch (e) { console.error(`${e.name}: ${e.message}`); process.exit(2); }
}
