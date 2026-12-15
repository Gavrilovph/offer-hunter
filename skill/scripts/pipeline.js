#!/usr/bin/env node
// Offline pipeline over JSON files. No network, no external actions.
// Data-dir commands: init | status | metrics <data_dir>; feedback <data_dir> add|undo|list
// Run-dir commands:  plan | collect | normalize | dedup | evaluate | all | enrich | report | finish <run_dir>; enrich-apply <run_dir> <file>
// Options: --now=ISO --report=path.md --days=N
import { existsSync, readFileSync, readdirSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPermissions, isAllowed, EXTERNAL_ACTIONS } from './permissions.js';
import { normalizeProfile } from './profile.js';
import { normalizeBatch, pageUrl, safeUrl, sourceIdOf } from './normalize.js';
import { normUrl, dedupVacancies, historyFromProfile } from './dedup.js';
import { evaluate, precheck, originGap } from './filter.js';
import { assertValid, validate, loadSchema } from './validate.js';
import { generateReport } from './report.js';
import { atomicWrite, readJson as readJsonPath, writeJson as writeJsonPath, readJsonl, replaceRunRecords, sha256, releaseLock, withRunGuard, STORE } from './storage.js';
import { applicationHistory, companyApplications, loadApplications } from './applications.js';
import { createRun, recover, hasState, loadState, updateState, startPhase, checkOwner, changedPhase, digest, lockPath, finishPhase, failPhase, completeRun, dataDirOf } from './state.js';
import { loadSources, saveSources, scanPlan, reconcileLedger, applyLedger, recordLinks, useCachedLinks, enrichmentQueue } from './sources.js';
import { runMetrics, aggregateMetrics, journalEntry } from './metrics.js';
import { setting } from './config.js';
import { loadFeedback, addFeedback, activeFeedback, feedbackEffects } from './feedback.js';
import { assessmentHash, indexAssessments } from './assessment.js';
import { rankResult } from './rank.js';
import { closedMarker } from './text.js';

export const FILES = Object.freeze({
  profile: 'profile.snapshot.json',
  plan: 'plan.json',
  raw: 'raw_vacancies.json',
  normalized: 'normalized_vacancies.json',
  opportunities: 'opportunities.json',
  assessments: 'assessments.json',
  filtered: 'filtered_vacancies.json',
  enrichment: 'enrichment_queue.json',
  ledger: 'sources_ledger.json',
  applyResults: 'apply_results.json',
  report: 'report.md',
  parts: 'parts',
});

// Removed by finish once history, scan state and the report copy are persisted. The run can no longer be re-evaluated.
export const PRUNE_AFTER_FINISH = Object.freeze([FILES.parts, FILES.enrichment, FILES.raw, FILES.normalized, FILES.opportunities, FILES.filtered]);

export { STORE };

export class PolicyError extends Error {
  constructor(message) { super(message); this.name = 'PolicyError'; }
}

const readJson = (dir, name) => readJsonPath(join(dir, name));
const writeJson = (dir, name, data) => writeJsonPath(join(dir, name), data);
const optional = (dir, name, fallback) => (existsSync(join(dir, name)) ? readJson(dir, name) : fallback);

// Stage 1 supports only search_only. Permissions come from config/permissions.json, never from run data.
export function policyOf(permissions = loadPermissions()) {
  if (permissions.execution_mode !== 'search_only') throw new PolicyError(`execution_mode "${permissions.execution_mode}" is not supported in Stage 1 (only "search_only")`);
  return { execution_mode: permissions.execution_mode, external_actions_allowed: EXTERNAL_ACTIONS.filter(a => isAllowed(a, permissions)), sent: 0 };
}

export function loadProfile(dir) {
  return normalizeProfile(readJson(dir, FILES.profile));
}

// ---------- run-dir steps ----------

export function stepPlan(dir, { now, profile }) {
  const plan = { schema_version: 1, generated_at: now.toISOString(), sources: scanPlan(profile, loadSources(dataDirOf(dir)), now) };
  writeJson(dir, FILES.plan, plan);
  if (hasState(dir)) updateState(dir, s => {
    s.profile_sha256 = digest(dir, FILES.profile);
    s.plan_sha256 = digest(dir, FILES.plan);
    s.raw_sha256 = null;
  }, now);
  return { sources: plan.sources.map(s => `${s.source_id}:${s.mode}`) };
}

// Plain JSON or a saved browser_cdp Runtime.evaluate result ({result: {value}}, value may be a JSON string).
function readPart(path) {
  const text = readFileSync(path, 'utf8');
  let data;
  try { data = JSON.parse(text); }
  catch (e) {
    const wrapper = JSON.parse(text.split(/\r?\n\r?\n/)[0]);
    if (!wrapper?.result) throw e;
    data = wrapper;
  }
  if (data.result && 'value' in data.result) data = data.result.value;
  return typeof data === 'string' ? JSON.parse(data) : data;
}

// parts/<source>.json (raw-vacancy arrays, or {items}) -> raw_vacancies.json. Dumps in parts/tmp/ are not read.
export function stepCollect(dir) {
  const partsDir = join(dir, FILES.parts);
  const schema = loadSchema('raw-vacancy');
  const files = {}, raw = [];
  const names = existsSync(partsDir) ? readdirSync(partsDir).filter(n => n.endsWith('.json')).sort() : [];
  if (!names.length && !existsSync(join(dir, FILES.ledger))) throw new Error('no collection parts or source ledger');
  for (const name of names) {
    const data = readPart(join(partsDir, name));
    const records = Array.isArray(data) ? data : data.items;
    if (!Array.isArray(records)) throw new Error(name + ': expected a vacancy array');
    const errors = records.flatMap((r, i) => validate(schema, r, schema, `${name}[${i}]`));
    if (errors.length) throw new Error(`${FILES.parts}/${name}: ${errors.slice(0, 5).map(e => `${e.path} ${e.message}`).join('; ')}`);
    files[name.replace(/\.json$/, '')] = records.length;
    raw.push(...records);
  }
  if (!raw.length && existsSync(join(dir, FILES.ledger))) {
    const missing = coverage(dir).sources.find(s => s.source_id !== 'discovery' && s.found > 0);
    if (missing) throw new Error('empty collection despite reported vacancies for ' + missing.source_id);
  }
  writeJson(dir, FILES.raw, raw);
  return { files, total: raw.length };
}

const urlKey = u => {
  if (!safeUrl(u)) throw new Error('invalid HTTPS URL');
  return 'https://' + normUrl(u);
};

// The page text decides closure too: an archived page is short and never becomes a description.
const closedOf = e => e.closed === true || !!closedMarker(e.text || '');

function originOf(e, now) {
  const evidence = e.evidence ?? closedMarker(e.text || '');
  return { url: e.url ?? null, chain: e.chain || [], page_status: e.page_status || 'unchecked', closed: closedOf(e), evidence, verified_at: now.toISOString() };
}

// `unchecked` = the page was not opened in this run (limit reached or the site stopped answering).
// Phase B results { "<url>": { page_status, closed, text, is_aggregator?, origin? } } -> the matching raw records.
// origin = { url, chain, page_status, closed, evidence, text } of the primary source behind an aggregator card or repost.
export function stepEnrichApply(dir, { now, input, profile }) {
  const byUrl = new Map(Object.entries(readPart(input)).map(([u, e]) => [urlKey(u), e]));
  const raw = readJson(dir, FILES.raw);
  const matched = new Set(), pendingOrigin = new Set();
  let updated = 0;
  for (const r of raw) {
    const key = pageUrl(r) && urlKey(pageUrl(r));
    const e = key && byUrl.get(key);
    if (!e) continue;
    if (!['ok', 'error', 'not_found', 'unchecked'].includes(e.page_status)) throw new Error('missing or invalid page_status');
    r.page_status = e.page_status;
    r.enrichment_attempted = true;
    if (e.page_status !== 'unchecked') r.verified_at = now.toISOString();
    if (!e.origin && e.text?.trim() && e.page_status === 'ok' && !closedOf(e)) r.full_description = e.text.trim();
    if (e.response_route) r.response_route = e.response_route;
    if (e.contacts) r.contacts = e.contacts;
    // What the card did not state, the page may.
    for (const field of ['published_at', 'work_format']) if (e[field] && !r[field]) r[field] = e[field];
    if (closedOf(e)) r.closed = true;
    if (e.is_aggregator) r.is_aggregator = true;
    if (e.origin) {
      if (e.origin.url != null && !safeUrl(e.origin.url)) throw new Error('invalid HTTPS origin URL');
      r.origin = originOf(e.origin, now);
      r.description_from_origin = false;
      if (e.origin.text?.trim() && r.origin.page_status === 'ok' && !r.origin.closed) {
        r.full_description = e.origin.text.trim();
        r.description_from_origin = true;
      }
    }
    assertValid('raw-vacancy', r);
    if (!r.closed && e.page_status === 'ok' && (!r.origin || (r.origin.url && r.origin.page_status === 'unchecked')) &&
        originGap({ ...r, source_id: sourceIdOf(r.platform) }, profile)) pendingOrigin.add(key);
    matched.add(key);
    updated++;
  }
  writeJson(dir, FILES.raw, raw);
  if (existsSync(join(dir, FILES.enrichment))) {
    const queue = readJson(dir, FILES.enrichment);
    for (const round of queue.rounds) {
      for (const batch of round.batches) batch.items = batch.items.filter(item => {
        const key = urlKey(item.url);
        if (pendingOrigin.has(key)) item.needs = 'origin';
        return !matched.has(key) || pendingOrigin.has(key);
      });
      round.batches = round.batches.filter(b => b.items.length);
    }
    queue.rounds = queue.rounds.filter(r => r.batches.length);
    queue.total = queue.rounds.reduce((n, r) => n + r.batches.reduce((m, b) => m + b.items.length, 0), 0);
    writeJson(dir, FILES.enrichment, queue);
  }
  return { input: byUrl.size, updated, unmatched: [...byUrl.keys()].filter(k => !matched.has(k)) };
}

function normalizeRun(dir, profile, now, sources = loadSources(dataDirOf(dir))) {
  const raw = readJson(dir, FILES.raw);
  if (!Array.isArray(raw)) throw new Error('raw_vacancies must be an array');
  const batch = normalizeBatch(raw, { now });
  const missing = new Set(batch.rejected.map(r => r.index));
  let index = 0;
  batch.vacancies = batch.vacancies.filter(v => {
    while (missing.has(index)) index++;
    const i = index++;
    if (pageUrl(v) || v.origin?.url) return true;
    batch.rejected.push({ index: i, error: 'missing direct link', raw: raw[i] });
    return false;
  });
  useCachedLinks(batch.vacancies, sources, profile, now);
  return batch;
}

export function stepNormalize(dir, { now, profile, policy }) {
  const { vacancies, rejected } = normalizeRun(dir, profile, now);
  writeJson(dir, FILES.normalized, { schema_version: 1, generated_at: now.toISOString(), policy, vacancies, rejected });
  return { input: vacancies.length + rejected.length, normalized: vacancies.length, rejected: rejected.length };
}

function groupRun(dir, profile, vacancies, exactOnly = false) {
  const dataDir = dataDirOf(dir);
  const fb = feedbackEffects(loadFeedback(dataDir));
  const history = [...historyFromProfile(profile), ...fb.history, ...applicationHistory(loadApplications(dataDir))];
  // Only previous visible decisions count as seen. Seen never means dismissed.
  const seenKeys = new Set();
  if (!exactOnly && hasState(dir)) {
    const current = loadState(dir).run_id;
    const { errors } = readJsonl(join(dataDir, STORE.vacancies), record => {
      if (record.type !== 'decision' || record.run_id === current || !['pass', 'needs_review'].includes(record.decision)) return;
      for (const key of record.identity_keys || [record.opportunity_id]) seenKeys.add(key);
    });
    if (errors.length) throw new Error('vacancies.jsonl: corrupt lines ' + errors.map(e => e.line).join(', '));
  }
  return dedupVacancies(vacancies, history, fb.links, { exactOnly, seenKeys });
}

export function stepDedup(dir, { now, policy, profile }) {
  const { vacancies } = readJson(dir, FILES.normalized);
  vacancies.forEach(v => assertValid('vacancy', v));
  const { opportunities, stats } = groupRun(dir, profile, vacancies);
  const applications = loadApplications(dataDirOf(dir));
  for (const o of opportunities) {
    o.company_applications = companyApplications(applications, { companies: o.snapshots.map(s => s.company), title: o.title, keys: o.identity_keys }, profile);
    o.input_hash = assessmentHash(o, profile);
    o.assessment_required = !precheck(o, profile, now);
  }
  writeJson(dir, FILES.opportunities, { schema_version: 1, generated_at: now.toISOString(), policy, stats, opportunities });
  return stats;
}

const countBy = list => list.reduce((acc, k) => ({ ...acc, [k]: (acc[k] || 0) + 1 }), {});

export function stepEvaluate(dir, { now, policy, profile }) {
  const { opportunities } = readJson(dir, FILES.opportunities);
  opportunities.forEach(o => o.snapshots.forEach(s => assertValid('vacancy', s)));
  const assessments = indexAssessments(optional(dir, FILES.assessments, { schema_version: 1, assessments: [] }), opportunities);
  const { examples } = feedbackEffects(loadFeedback(dataDirOf(dir)));
  const results = opportunities.map(o => {
    const r = { ...o, evaluation: evaluate(o, profile, now, assessments.get(o.opportunity_id)) };
    const draft_hash = sha256(JSON.stringify([o.input_hash, assessments.get(o.opportunity_id) || null]));
    return { ...r, draft_hash, ranking: rankResult(r, profile, examples) };
  });
  const decisions = results.map(r => r.evaluation);
  const summary = {
    total: results.length,
    pass: 0, needs_review: 0, block: 0, ...countBy(decisions.map(d => d.decision)),
    blocked_reasons: countBy(decisions.filter(d => d.blocked_reason).map(d => d.blocked_reason)),
    review_reasons: countBy(decisions.filter(d => d.decision === 'needs_review').flatMap(d => d.review_reasons)),
    readiness: countBy(results.filter(r => r.ranking).map(r => r.ranking.readiness)),
    unassessed: results.filter(r => r.assessment_required && r.evaluation.review_reasons.some(c => c.startsWith('assessment-'))).length,
  };
  writeJson(dir, FILES.filtered, { schema_version: 1, generated_at: now.toISOString(), policy, summary, results });
  return summary;
}

// Round-robin queue of descriptions to open / links to verify (Phase B).
export function stepEnrich(dir, { now, profile }) {
  const sources = loadSources(dataDirOf(dir));
  const { vacancies } = normalizeRun(dir, profile, now, sources);
  const { opportunities } = groupRun(dir, profile, vacancies, true);
  const results = opportunities.map(o => ({
    ...o, evaluation: { decision: precheck(o, profile, now) ? 'block' : 'needs_review' },
  }));
  const queue = enrichmentQueue({ results }, sources, profile, now);
  writeJson(dir, FILES.enrichment, { schema_version: 1, generated_at: now.toISOString(), ...queue });
  return { total: queue.total, rounds: queue.rounds.length };
}

// sources_ledger.json is required; apply_results.json (drafts) is optional. Writes report.md (+ copy to reportPath).
function coverage(dir, filtered) {
  const observed = filtered && new Set(filtered.results.flatMap(r => r.snapshots.map(x => x.source_id)));
  return reconcileLedger(assertValid('sources-ledger', readJson(dir, FILES.ledger)), optional(dir, FILES.plan, { sources: [] }).sources, observed);
}

function reportOutput(dir, profile, now) {
  const state = hasState(dir) ? loadState(dir) : null;
  const filtered = readJson(dir, FILES.filtered);
  return generateReport({
    filtered,
    ledger: coverage(dir, filtered),
    applyResults: optional(dir, FILES.applyResults, []),
    profile: state?.timezone ? { ...profile, timezone: state.timezone } : profile,
    now: state?.timezone ? new Date(state.created_at) : now,
  });
}

function safeReportPath(dir, path) {
  const state = hasState(dir) ? loadState(dir) : null;
  const base = resolve(state ? dataDirOf(dir) : dir, 'reports');
  if (dirname(resolve(path)) !== base || !basename(path).endsWith('.md') ||
      (existsSync(base) && lstatSync(base).isSymbolicLink())) throw new Error('report must be an .md file in the reports directory');
  if (state && basename(path) === state.run_id.slice(0, 10) + '.md') return join(base, state.run_id + '.md');
  if (state && basename(path) !== state.run_id + '.md') throw new Error('report name must match run_id');
  return resolve(path);
}

export function stepReport(dir, { now, profile, reportPath }) {
  const { markdown, stats } = reportOutput(dir, profile, now);
  if (reportPath) reportPath = safeReportPath(dir, reportPath);
  atomicWrite(join(dir, FILES.report), markdown);
  if (reportPath) atomicWrite(reportPath, markdown);
  return { ...stats, path: reportPath || join(dir, FILES.report) };
}

// Persists the run: source watermarks + link cache, jsonl history, metrics, journal, lock release.
// Replays replace this run only. The planned scan boundary does not move on retries.
export function stepFinish(dir, ctx) {
  return withRunGuard(lockPath(dataDirOf(dir)), () => persistRun(dir, ctx));
}

function persistRun(dir, { now, profile, clock = () => now }) {
  const state = loadState(dir);
  if (state.phases.finish.status === 'completed') {
    releaseLock(lockPath(dataDirOf(dir)), state.run_id);
    const pruned = state.cleanup_pending ? pruneRun(dir, state) : state.pruned;
    return { already_finished: true, status: state.status, metrics: state.metrics, profile_updates: state.profile_updates, pruned };
  }
  checkOwner(dir);
  const attemptStart = now;
  if (state.phases.finish.status === 'in_progress') now = new Date(state.phases.finish.started_at);
  if (state.phases.report.status !== 'completed') throw new Error('finish requires a completed report phase');
  const stale = changedPhase(dir, state);
  if (stale) throw new Error('stale run: redo ' + stale);
  const report = state.phases.report;
  const path = report.counts.path;
  if (path !== join(dir, FILES.report)) safeReportPath(dir, path);
  const expected = reportOutput(dir, profile, new Date(report.finished_at)).markdown;
  if (sha256(expected) !== report.sha256 || !existsSync(path) || readFileSync(path, 'utf8') !== expected) throw new Error('stale or missing report copy');
  const dataDir = dataDirOf(dir), runId = state.run_id;
  const normalized = readJson(dir, FILES.normalized), opportunities = readJson(dir, FILES.opportunities), filtered = readJson(dir, FILES.filtered);
  const ledger = coverage(dir, filtered);
  const applyResults = assertValid('apply-results', optional(dir, FILES.applyResults, []));
  const plan = optional(dir, FILES.plan, { sources: [] }).sources;

  for (const file of [STORE.vacancies, STORE.applications, STORE.feedback]) {
    const { errors } = readJsonl(join(dataDir, file), () => {});
    if (errors.length) throw new Error(file + ': corrupt lines ' + errors.map(e => e.line).join(', '));
  }
  const applied = applyLedger(loadSources(dataDir), ledger, plan, profile, new Date(optional(dir, FILES.plan, {}).generated_at || state.created_at));
  const changes = applied.changes;
  if (state.phases.finish.status !== 'in_progress') startPhase(dir, 'finish', now);
  replaceRunRecords(join(dataDir, STORE.vacancies), runId, [
    ...normalized.rejected.map(({ index, raw, error }) => ({ type: 'rejection', run_id: runId, index, source_id: sourceIdOf(raw?.platform), error })),
    ...normalized.vacancies.map(v => ({ type: 'observation', run_id: runId, observed_at: v.discovered_at, vacancy: v })),
    ...filtered.results.map(r => ({ type: 'decision', run_id: runId, opportunity_id: r.opportunity_id, member_ids: r.member_ids, identity_keys: r.identity_keys, decision: r.evaluation.decision, blocked_reason: r.evaluation.blocked_reason, review_reasons: r.evaluation.review_reasons, evaluated_at: r.evaluation.evaluated_at })),
  ]);
  replaceRunRecords(join(dataDir, STORE.applications), runId,
    applyResults.map(a => ({ type: 'draft', run_id: runId, opportunity_id: a.opportunity_id, action: a.action, has_draft: !!a.cover_letter_draft?.trim(), sent: false, at: now.toISOString() })));

  // Count work through the history writes, excluding downtime before a retry.
  const end = new Date(now.getTime() + Math.max(0, clock() - attemptStart));
  Object.assign(state.phases.finish, { started_at: now.toISOString(), finished_at: end.toISOString() });
  const metrics = runMetrics({ plan, normalized, opportunities, filtered, ledger, applyResults, state, now: end });
  const status = metrics.sources_incomplete.length || metrics.unassessed || metrics.rejected ? 'partial' : 'completed';
  const journalPath = join(dataDir, STORE.journal);
  const profile_updates = { last_run_date: runId.slice(0, 10) };
  if (ledger.sources.some(s => s.source_id === 'discovery' && s.status === 'checked')) profile_updates.last_full_discovery_date = profile_updates.last_run_date;
  const entry = journalEntry({ state: { ...state, status, updated_at: end.toISOString() }, ledger, metrics,
    profile: { ...profile, ...profile_updates }, timeZone: state.timezone || setting(profile, 'timezone') });
  const journal = existsSync(journalPath) ? readFileSync(journalPath, 'utf8') : '';
  const at = journal.indexOf(`### ${runId}\n`);
  if (at === -1) atomicWrite(journalPath, journal + '\n' + entry);
  else {
    const next = journal.indexOf('\n### ', at + 1);
    atomicWrite(journalPath, journal.slice(0, at) + entry + (next === -1 ? '' : journal.slice(next)));
  }
  checkOwner(dir);
  saveSources(dataDir, recordLinks(applied.sources, normalized.vacancies));
  const cleanup = PRUNE_AFTER_FINISH.filter(n => existsSync(join(dir, n)));
  if (path !== join(dir, FILES.report)) cleanup.push(FILES.report);
  const completed = completeRun(dir, { status, metrics, now: end, profileUpdates: profile_updates, cleanup });
  const pruned = pruneRun(dir, completed);
  return { status, watermarks: changes, metrics, pruned, profile_updates };
}

// Only delete known intermediate files. A retry after a partial cleanup
// records the same list and must still have a verified report copy.
function pruneRun(dir, state) {
  const names = [...PRUNE_AFTER_FINISH, FILES.report].filter(n => state.cleanup_pending.includes(n));
  if (names.includes(FILES.report)) {
    const report = state.phases.report;
    const path = safeReportPath(dir, report.counts.path);
    if (!existsSync(path) || sha256(readFileSync(path)) !== report.sha256) throw new Error('stale or missing report copy');
  }
  names.forEach(n => rmSync(join(dir, n), { recursive: true, force: true }));
  updateState(dir, s => { s.pruned = names; delete s.cleanup_pending; }, new Date(state.updated_at));
  return names;
}

// Run-dir step -> manifest phase.
const PHASE_OF = { stepNormalize: 'normalize', stepDedup: 'dedup', stepEvaluate: 'evaluate', stepReport: 'report' };

function tracked(step, dir, ctx) {
  const phase = PHASE_OF[step.name];
  const track = phase && hasState(dir);
  if (track) startPhase(dir, phase, ctx.now);
  try {
    if (track && phase !== 'normalize') {
      const handoff = { evaluate: 'assess', report: 'drafts' }[phase];
      const state = loadState(dir);
      const stale = changedPhase(dir, state, handoff || phase);
      if (stale === 'collect' && state.phases.collect.status === 'partial') throw new Error(`${ledgerProblem(dir) || FILES.ledger + ' changed after normalize'}; correct it if needed, then run normalize again`);
      if (stale) throw new Error('stale run: redo ' + stale);
    }
    const result = step(dir, ctx);
    if (track) {
      if (phase === 'evaluate') finishPhase(dir, 'assess', { counts: { unassessed: result.unassessed }, now: ctx.now });
      if (phase === 'report') finishPhase(dir, 'drafts', { now: ctx.now });
      finishPhase(dir, phase, { counts: result, now: ctx.clock() });
    }
    return result;
  } catch (e) {
    if (track) failPhase(dir, phase, e.message, ctx.now);
    throw e;
  }
}

// Why the collect phase cannot be closed, or null when the sources ledger is valid.
function ledgerProblem(dir) {
  if (!existsSync(join(dir, FILES.ledger))) return `${FILES.ledger} is missing`;
  const [error] = validate(loadSchema('sources-ledger'), readJson(dir, FILES.ledger));
  return error ? `${FILES.ledger} is invalid: ${error.path} ${error.message}` : null;
}

// normalize closes the collect phase (completed with a valid ledger, partial without) and records the profile hash.
function closeCollect(dir, now) {
  if (!hasState(dir)) return;
  const ledgerOk = !ledgerProblem(dir);
  const profileHash = sha256(readFileSync(join(dir, FILES.profile), 'utf8'));
  const raw = readJson(dir, FILES.raw).length;
  updateState(dir, s => {
    if (s.plan_sha256 && (s.profile_sha256 !== profileHash || s.plan_sha256 !== digest(dir, FILES.plan))) throw new Error('stale run: redo plan');
    s.profile_sha256 = profileHash;
    s.raw_sha256 = digest(dir, FILES.raw);
    if (s.phases.enrich?.status === 'in_progress' && optional(dir, FILES.enrichment, {}).total !== 0) throw new Error('enrichment queue is missing or not empty');
    s.phases.enrich = { ...s.phases.enrich, status: 'completed', finished_at: s.phases.enrich?.finished_at || now.toISOString() };
    s.phases.collect = { ...s.phases.collect, status: ledgerOk ? 'completed' : 'partial', finished_at: s.phases.collect.finished_at || now.toISOString(),
      counts: { ...s.phases.collect.counts, raw, ledger: ledgerOk } };
  }, now);
}

const RUN_STEPS = {
  plan: [stepPlan], collect: [stepCollect], normalize: [stepNormalize], dedup: [stepDedup], evaluate: [stepEvaluate],
  all: [stepNormalize, stepDedup, stepEvaluate], enrich: [stepEnrich], 'enrich-apply': [stepEnrichApply], report: [stepReport], finish: [stepFinish],
};

export function runPipeline(command, dir, { now: fixedNow, permissions, reportPath, input } = {}) {
  const clock = () => fixedNow ?? new Date();
  const now = clock();
  if (!RUN_STEPS[command]) throw new Error(`unknown command "${command}" (expected ${[...Object.keys(RUN_STEPS), 'init', 'status', 'metrics'].join(' | ')})`);
  const state = hasState(dir) ? loadState(dir) : null;
  if (state && state.phases.finish.status === 'completed') {
    if (command !== 'finish') throw new Error('run was pruned after finish; start a new run');
  } else if (state) checkOwner(dir);
  const policy = policyOf(permissions);
  const { profile, warnings } = state?.phases.finish.status === 'completed' ? { warnings: [] } : loadProfile(dir);
  if (state && ['plan', 'collect'].includes(command)) startPhase(dir, 'collect', now);
  if (state && command === 'enrich-apply' && (state.phases.enrich.status === 'pending' ||
      !existsSync(join(dir, FILES.enrichment)))) throw new Error('run enrich first');
  if (state && ['enrich', 'enrich-apply'].includes(command)) startPhase(dir, 'enrich', now);
  if (RUN_STEPS[command][0] === stepNormalize) {
    if (state && !state.plan_sha256) stepPlan(dir, { profile, now: new Date(state.created_at) });
    closeCollect(dir, now);
  }
  const out = { command, run_dir: dir, now: now.toISOString(), policy, profile_warnings: warnings };
  for (const step of RUN_STEPS[command]) out[step.name.replace(/^step/, '').toLowerCase()] = tracked(step, dir, { now: clock(), clock, policy, profile, reportPath, input });
  if (state && command === 'collect') {
    finishPhase(dir, 'collect', { counts: out.collect, now });
    updateState(dir, s => { s.raw_sha256 = digest(dir, FILES.raw); }, now);
  }
  if (state && ['enrich', 'enrich-apply'].includes(command)) {
    const pending = readJson(dir, FILES.enrichment);
    const queue = { total: pending.total, rounds: pending.rounds.length };
    updateState(dir, s => {
      s.raw_sha256 = digest(dir, FILES.raw);
      const p = s.phases.enrich;
      p.counts = queue;
      if (!queue.total) Object.assign(p, { status: 'completed', finished_at: now.toISOString() });
    }, now);
    if (command === 'enrich-apply') out.remaining = queue.total;
  }
  return out;
}

// ---------- data-dir commands ----------

// feedback: action add (fields: type, opportunity_id, other_id, company, title, url, note) | undo (ref) | list.
function feedbackCommand(dataDir, action, fields, now) {
  if (action === 'add') return { added: addFeedback(dataDir, fields, now) };
  if (action === 'undo') return { added: addFeedback(dataDir, { type: 'undo', ref: fields.ref }, now) };
  if (action === 'list') {
    const records = loadFeedback(dataDir);
    const { proposals } = feedbackEffects(records);
    return { active: activeFeedback(records), undone: records.filter(r => r.type === 'undo').map(r => r.ref), proposals };
  }
  throw new Error(`unknown feedback action "${action}" (expected add | undo | list)`);
}

export function runDataCommand(command, dataDir, { now = new Date(), permissions, days, timeZone, action, fields = {} } = {}) {
  const policy = policyOf(permissions);
  if (command === 'init') return { command, policy, ...createRun(dataDir, { now, timeZone }) };
  if (command === 'status') return { command, policy, ...recover(dataDir) };
  if (command === 'metrics') return { command, ...aggregateMetrics(dataDir, { now, days: days ?? setting({}, 'metrics_window_days') }) };
  if (command === 'feedback') return { command, action, ...feedbackCommand(dataDir, action, fields, now) };
  throw new Error(`unknown command "${command}"`);
}

const DATA_COMMANDS = new Set(['init', 'status', 'metrics', 'feedback']);
const FEEDBACK_ARGS = { type: 'type', opportunity: 'opportunity_id', other: 'other_id', company: 'company', title: 'title', url: 'url', note: 'note', id: 'ref' };
const EXIT = { PolicyError: 3, LockError: 4, FeedbackError: 2 };

// realpath on both sides: the skill is usually installed as a symlink (~/.claude/skills/job-search-os).
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [command, dir, ...rest] = process.argv.slice(2);
  const arg = name => rest.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (!command || !dir) {
    console.error('usage: node scripts/pipeline.js <init|status|metrics> <data_dir> | feedback <data_dir> <add|undo|list> [--type= --opportunity= --other= --company= --title= --url= --note= --id=] | <plan|collect|normalize|dedup|evaluate|all|enrich|report|finish> <run_dir> | enrich-apply <run_dir> <file> [--now=ISO] [--report=path.md] [--days=N] [--tz=IANA]');
    process.exit(1);
  }
  try {
    const now = arg('now') ? new Date(arg('now')) : undefined;
    const fields = Object.fromEntries(Object.entries(FEEDBACK_ARGS).map(([a, f]) => [f, arg(a)]).filter(([, v]) => v));
    const out = DATA_COMMANDS.has(command)
      ? runDataCommand(command, resolve(dir), { now, days: arg('days') && Number(arg('days')), timeZone: arg('tz'), action: rest[0], fields })
      : runPipeline(command, resolve(dir), { now, reportPath: arg('report') && resolve(arg('report')), input: command === 'enrich-apply' && rest[0] && resolve(rest[0]) });
    console.log(JSON.stringify(out, null, 2));
  } catch (e) {
    console.error(`${e.name}: ${e.message}`);
    process.exit(EXIT[e.name] ?? 2);
  }
}
