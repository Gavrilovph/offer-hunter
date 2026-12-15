import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { assertValid, validate, loadSchema } from './validate.js';
import { readJson, writeJson, acquireLock, releaseLock, withRunGuard, LockError, sha256 } from './storage.js';
import { setting } from './config.js';

export const PHASES = Object.freeze(['collect', 'enrich', 'normalize', 'dedup', 'assess', 'evaluate', 'drafts', 'report', 'finish']);
const RELEASE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Artifact that proves a phase, and the schema it must satisfy (null = must exist and be non-empty).
const ARTIFACTS = {
  collect: [['raw_vacancies.json', null], ['sources_ledger.json', 'sources-ledger']],
  enrich: [], assess: [], drafts: [],
  normalize: [['normalized_vacancies.json', null]],
  dedup: [['opportunities.json', null]],
  evaluate: [['filtered_vacancies.json', 'filtered']],
  report: [['report.md', null]],
  finish: [],
};

export const runsDir = dataDir => join(dataDir, 'runs');
export const lockPath = dataDir => join(dataDir, 'run.lock');
export const statePath = runDir => join(runDir, 'state.json');
export const dataDirOf = runDir => dirname(dirname(runDir));

export function localDate(now, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

// YYYY-MM-DD, then YYYY-MM-DD-2, -3 … — an existing run directory is never reused or overwritten.
export function newRunId(dataDir, now, timeZone = 'UTC') {
  const base = localDate(now, timeZone);
  const taken = new Set(existsSync(runsDir(dataDir)) ? readdirSync(runsDir(dataDir)) : []);
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

const phase = () => ({ status: 'pending', started_at: null, finished_at: null, counts: null, error: null });

export function createRun(dataDir, options = {}) {
  return withRunGuard(lockPath(dataDir), () => initRun(dataDir, options));
}

function initRun(dataDir, { now = new Date(), timeZone = 'UTC' }) {
  const path = lockPath(dataDir);
  if (existsSync(path)) {
    const holder = readJson(path);
    const previous = join(runsDir(dataDir), holder.run_id);
    if (hasState(previous) && readJson(statePath(previous)).phases?.finish?.status === 'in_progress') {
      throw new LockError('resume interrupted finish for ' + holder.run_id, holder);
    }
  }
  const runId = newRunId(dataDir, now, timeZone);
  const lock = acquireLock(lockPath(dataDir), { run_id: runId }, { now, staleMs: setting({}, 'lock_stale_hours') * 3600e3 });
  const runDir = join(runsDir(dataDir), runId);
  mkdirSync(runsDir(dataDir), { recursive: true });
  mkdirSync(runDir);
  const state = {
    schema_version: 1, run_id: runId, release_version: RELEASE, timezone: timeZone,
    created_at: now.toISOString(), updated_at: now.toISOString(), status: 'in_progress', profile_sha256: null,
    phases: Object.fromEntries(PHASES.map(p => [p, phase()])), sources: {}, metrics: null,
    errors: lock.took_over ? [{ phase: 'collect', error: `stale lock of run ${lock.took_over.run_id} taken over`, at: now.toISOString() }] : [],
  };
  writeJson(statePath(runDir), assertValid('run-state', state));
  return { run_id: runId, run_dir: runDir, took_over: lock.took_over };
}

export const hasState = runDir => existsSync(statePath(runDir));
export const loadState = runDir => assertValid('run-state', readJson(statePath(runDir)));

export function updateState(runDir, fn, now = new Date()) {
  const state = loadState(runDir);
  fn(state);
  state.updated_at = now.toISOString();
  writeJson(statePath(runDir), assertValid('run-state', state));
  return state;
}

export function checkOwner(dir) {
  const lock = lockPath(dataDirOf(dir));
  const holder = existsSync(lock) && readJson(lock);
  if (!holder || holder.run_id !== loadState(dir).run_id) throw new LockError('run no longer owns the lock', holder);
}

export function startPhase(runDir, name, now = new Date()) {
  return updateState(runDir, s => {
    const previous = s.phases[name];
    for (const later of PHASES.slice(PHASES.indexOf(name) + 1)) s.phases[later] = phase();
    const continued = ['collect', 'enrich'].includes(name) && previous?.status === 'in_progress';
    s.phases[name] = { ...phase(), status: 'in_progress', started_at: continued ? previous.started_at : now.toISOString() };
  }, now);
}

// A file can be valid JSON and still belong to a previous revision of the run.
const FILE_FOR = {
  normalize: 'normalized_vacancies.json', dedup: 'opportunities.json', assess: 'assessments.json',
  evaluate: 'filtered_vacancies.json', drafts: 'apply_results.json', report: 'report.md',
};
export const digest = (dir, file) => existsSync(join(dir, file)) ? sha256(readFileSync(join(dir, file))) : null;
export function changedPhase(dir, state, before = 'finish') {
  if (state.profile_sha256 && state.profile_sha256 !== digest(dir, 'profile.snapshot.json')) return 'plan';
  if (state.plan_sha256 && state.plan_sha256 !== digest(dir, 'plan.json')) return 'plan';
  if (state.raw_sha256 && state.raw_sha256 !== digest(dir, 'raw_vacancies.json')) return 'normalize';
  for (const name of PHASES.slice(0, PHASES.indexOf(before))) {
    const p = state.phases[name];
    if (!p || p.status !== 'completed') return name;
    if (Object.hasOwn(p, 'sha256') && p.sha256 !== digest(dir, FILE_FOR[name])) return name;
    if (name === 'report' && p.ledger_sha256 !== digest(dir, 'sources_ledger.json')) return name;
  }
  return null;
}

export function finishPhase(runDir, name, { status = 'completed', counts = null, now = new Date() } = {}) {
  return updateState(runDir, s => {
    const p = s.phases[name] = { ...s.phases[name], status, finished_at: now.toISOString(), counts };
    if (name === 'assess') p.started_at = s.phases.dedup.finished_at;
    if (name === 'drafts') p.started_at = s.phases.evaluate.finished_at;
    if (FILE_FOR[name]) p.sha256 = digest(runDir, FILE_FOR[name]);
    if (name === 'report') p.ledger_sha256 = digest(runDir, 'sources_ledger.json');
  }, now);
}

export function failPhase(runDir, name, error, now = new Date()) {
  return updateState(runDir, s => {
    s.phases[name] = { ...s.phases[name], status: 'failed', finished_at: now.toISOString(), error: String(error) };
    s.errors.push({ phase: name, error: String(error), at: now.toISOString() });
  }, now);
}

export function completeRun(runDir, { status, metrics, profileUpdates, cleanup, now }) {
  const s = updateState(runDir, st => {
    Object.assign(st, { status, metrics, profile_updates: profileUpdates, cleanup_pending: cleanup });
    Object.assign(st.phases.finish, { status: 'completed', finished_at: now.toISOString() }); }, now);
  releaseLock(lockPath(dataDirOf(runDir)), s.run_id);
  return s;
}

function artifactProblems(runDir, name) {
  const problems = [];
  for (const [file, schema] of ARTIFACTS[name]) {
    const path = join(runDir, file);
    if (!existsSync(path)) { problems.push(`${file} missing`); continue; }
    const text = readFileSync(path, 'utf8');
    if (!text.trim()) { problems.push(`${file} empty`); continue; }
    if (!file.endsWith('.json')) continue;
    let data;
    try { data = JSON.parse(text); } catch (e) { problems.push(`${file} corrupt: ${e.message}`); continue; }
    if (schema) {
      const errs = validate(loadSchema(schema), data);
      if (errs.length) problems.push(`${file} invalid: ${errs.slice(0, 3).map(e => `${e.path} ${e.message}`).join('; ')}`);
    }
  }
  return problems;
}

// Latest run of the data dir, its next phase, and why. A phase counts as done only if the manifest
// says so AND its artifacts exist and validate; a corrupt state.json makes the whole run unusable.
export function recover(dataDir) {
  const dir = runsDir(dataDir);
  const runs = existsSync(dir) ? readdirSync(dir).filter(n => hasState(join(dir, n))).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })) : [];
  if (!runs.length) return { run_id: null, next_phase: 'init', problems: [] };
  const active = existsSync(lockPath(dataDir)) && readJson(lockPath(dataDir)).run_id;
  const runId = runs.includes(active) ? active : runs.at(-1), runDir = join(dir, runId);
  let state;
  try { state = loadState(runDir); } catch (e) { return { run_id: runId, run_dir: runDir, next_phase: 'init', problems: [`state.json unusable: ${e.message}`] }; }
  if (state.phases.finish.status === 'completed') {
    const pending = state.cleanup_pending || active === runId;
    return { run_id: runId, run_dir: runDir, status: state.status, next_phase: pending ? 'finish' : null,
      problems: pending ? ['finish cleanup pending'] : [], profile_updates: state.profile_updates };
  }
  if (!state.plan_sha256) return { run_id: runId, run_dir: runDir, next_phase: 'plan',
    problems: existsSync(join(runDir, 'profile.snapshot.json')) ? [] : ['profile.snapshot.json missing'] };
  const problems = [];
  const stale = changedPhase(runDir, state);
  if (stale === 'plan') return { run_id: runId, run_dir: runDir, next_phase: 'plan', problems: ['profile or plan changed'] };
  for (const name of PHASES) {
    const p = state.phases[name] || phase();
    if (p.status === 'pending' && (name === 'assess' || name === 'drafts')) {
      const data = readJson(join(runDir, name === 'assess' ? 'opportunities.json' : 'filtered_vacancies.json'));
      const file = join(runDir, FILE_FOR[name]);
      try {
        const supplied = existsSync(file) ? assertValid(name === 'assess' ? 'assessments' : 'apply-results', readJson(file)) : null;
        // Every opportunity needs an assessment. Drafts are optional, but a supplied one must match its vacancy.
        const ready = name === 'assess'
          ? data.opportunities.filter(o => o.assessment_required).every(o => supplied?.assessments.some(a => a.opportunity_id === o.opportunity_id && a.input_hash === o.input_hash))
          : (supplied || []).every(a => data.results.some(r => r.opportunity_id === a.opportunity_id && r.draft_hash === a.draft_hash));
        if (ready) continue;
      } catch (e) { problems.push(e.message); }
    }
    const issues = p.status === 'completed' ? artifactProblems(runDir, name) : [];
    if (p.status === 'completed' && name === stale && !issues.length) issues.push('input or output changed');
    if (name === 'report' && p.status === 'completed' && p.counts?.path &&
        (!existsSync(p.counts.path) || sha256(readFileSync(p.counts.path)) !== p.sha256)) issues.push('report copy missing or changed');
    problems.push(...issues.map(i => `${name}: ${i}`));
    if (p.status !== 'completed' || issues.length) return { run_id: runId, run_dir: runDir, status: state.status, next_phase: name, phase_status: p.status, problems };
  }
  return { run_id: runId, run_dir: runDir, status: state.status, next_phase: null, problems };
}
