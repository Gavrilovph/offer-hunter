// What a change of settings would do to the vacancies already found. Reads the history, writes nothing.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { applicationHistory, loadApplications } from './applications.js';
import { assessmentHash } from './assessment.js';
import { dedupVacancies } from './dedup.js';
import { feedbackEffects, loadFeedback } from './feedback.js';
import { evaluate } from './filter.js';
import { pageUrl } from './normalize.js';
import { FILES } from './pipeline.js';
import { rankResult } from './rank.js';
import { byFit } from './report.js';
import { runsDir } from './state.js';
import { readJson, readJsonl, STORE } from './storage.js';

const PREVIEW_DAYS = 30, MAX_LISTED = 10;
// These are weighed by Claude while it reads a vacancy, so a saved assessment shows only a part of the effect.
const READ_WITH = ['job_title', 'role_aliases', 'core_stack', 'user_blockers_tech', 'semantic_rules', 'excluded_duties'];
// These decide what is collected, and saved vacancies cannot show that.
const COLLECT_WITH = ['keywords', 'platforms', 'platform_exclusions', 'telegram_channels', 'linkedin_regions', 'threads_accounts', 'threads_queries', 'first_run_days', 'threads_first_run_days', 'daily_overlap_days', 'threads_overlap_days', 'telegram_overlap_posts', 'full_rescan_interval_days', 'link_check_ttl_hours', 'batch_size', 'discovery_enabled', 'timezone'];
export const effectOf = settings => (settings.some(s => READ_WITH.includes(s)) ? 'partly' : settings.every(s => COLLECT_WITH.includes(s)) ? 'next_search' : 'exact');

// The newest saved version of every vacancy with the newest assessment of it.
export function savedVacancies(dataDir, now = new Date()) {
  const vacancies = new Map(), assessments = new Map(), since = now - PREVIEW_DAYS * 864e5;
  const { errors } = readJsonl(join(dataDir, STORE.vacancies), r => {
    if (r.type === 'observation' && Date.parse(r.observed_at) >= since) { vacancies.delete(r.vacancy.id); vacancies.set(r.vacancy.id, r.vacancy); }
  });
  if (errors.length) throw new Error(`${STORE.vacancies}: unreadable lines ${errors.map(e => e.line).join(', ')}`);
  const runs = existsSync(runsDir(dataDir)) ? readdirSync(runsDir(dataDir)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })) : [];
  for (const run of runs) {
    const file = join(runsDir(dataDir), run, FILES.assessments);
    if (existsSync(file)) for (const a of readJson(file).assessments) assessments.set(a.opportunity_id, a);
  }
  const feedback = feedbackEffects(loadFeedback(dataDir));
  const { opportunities } = dedupVacancies([...vacancies.values()], [...feedback.history, ...applicationHistory(loadApplications(dataDir))], feedback.links);
  return { opportunities, assessments, examples: feedback.examples };
}

// Judged by the settings alone: a vacancy the user has hidden or applied to is marked with `closed` and still evaluated,
// as of the day it was found, so that age never looks like an effect of the change.
export function judge({ opportunities, assessments, examples }, profile) {
  const configured = { tech_blocker: profile.user_blockers_tech, semantic_rule: profile.semantic_rules };
  const known = e => !Object.hasOwn(configured, e.criterion) || configured[e.criterion]?.some(t => t.toLowerCase() === e.term?.toLowerCase());
  const results = opportunities.map(saved => {
    const o = { ...saved, user_state: null }, a = assessments.get(o.opportunity_id);
    const found = new Date(Math.max(...o.snapshots.map(s => Date.parse(s.discovered_at))));
    const evaluation = evaluate(o, profile, found, a && { ...a, input_hash: assessmentHash(o, profile), evidence: a.evidence.filter(known) });
    const r = { ...o, evaluation };
    return { ...r, closed: saved.user_state ?? null, ranking: rankResult(r, profile, examples) };
  });
  return new Map(results.map(r => [r.opportunity_id, r]));
}

export const verdict = r => ({ decision: r.evaluation.decision, reasons: r.evaluation.blocked_reason ? [r.evaluation.blocked_reason] : r.evaluation.review_reasons, fit_score: r.ranking?.fit_score ?? null });
const named = r => ({ opportunity_id: r.opportunity_id, title: r.title, company: r.company, url: pageUrl(r) });
export const findJudged = (judged, key) => judged.get(key) ?? [...judged.values()].find(r => r.identity_keys.includes(key) || r.member_ids?.includes(key)) ?? null;

const listed = (list, view) => ({ total: list.length, first: list.slice(0, MAX_LISTED).map(view) });

// `keys`: the vacancies the proposal is based on. They are shown even when nothing changes for them.
export function compare(saved, before, after, keys = []) {
  const [a, b] = [judge(saved, before), judge(saved, after)];
  const pairs = [...a.values()].map(x => [x, b.get(x.opportunity_id)]);
  const line = ([x, y]) => ({ ...named(x), before: verdict(x), after: verdict(y) });
  const open = pairs.filter(([x]) => !x.closed);
  const shown = r => r.evaluation.decision !== 'block';
  // Places are counted among the vacancies shown both before and after, so a vacancy that comes back does not move the others.
  const both = open.filter(([x, y]) => shown(x) && shown(y));
  const places = i => new Map(both.map(pair => pair[i]).sort(byFit).map((r, n) => [r.opportunity_id, n + 1]));
  const [was, now] = [places(0), places(1)];
  const ranked = both.map(([x, y]) => ({ ...named(x), place: [was.get(x.opportunity_id), now.get(x.opportunity_id)], fit_score: [x.ranking.fit_score, y.ranking.fit_score], readiness: [x.ranking.readiness, y.ranking.readiness] }));
  const shift = r => [r.place, r.fit_score].map(([from, to]) => Math.abs((to ?? 0) - (from ?? 0)));
  const reranked = ranked.filter(r => [r.place, r.fit_score, r.readiness].some(([from, to]) => from !== to))
    .sort((a, b) => shift(b)[0] - shift(a)[0] || shift(b)[1] - shift(a)[1]);
  return {
    checked: open.length, shown_before: open.filter(([x]) => shown(x)).length, shown_after: open.filter(([, y]) => shown(y)).length,
    hidden: listed(open.filter(([x, y]) => shown(x) && !shown(y)), line),
    returned: listed(open.filter(([x, y]) => !shown(x) && shown(y)), line),
    changed: listed(both.filter(([x, y]) => x.evaluation.decision !== y.evaluation.decision), line),
    reranked: listed(reranked, r => r),
    examples: keys.map(key => { const x = findJudged(a, key); return x ? line([x, b.get(x.opportunity_id)]) : { opportunity_id: key, saved: false }; }),
  };
}
