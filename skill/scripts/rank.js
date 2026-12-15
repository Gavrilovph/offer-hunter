// Ranking after hard filters: fit score (how well the known facts match) and completeness
// (how much of the weighted picture is known). Unknown is not a misfit; a score is not a hiring probability.
import { quoteVerified, confirmedSkill } from './assessment.js';
import { norm } from './text.js';
import { normCompany } from './dedup.js';
import { setting } from './config.js';

export const FACTORS = Object.freeze(['role', 'mandatory_skills', 'experience', 'geo_format', 'salary', 'desirable_skills']);

const criterion = (r, name) => r.evaluation.criteria.find(c => c.criterion === name);

// 1 fits, 0.5 partly (known review), null unknown.
function criterionScore(c) {
  if (!c || c.result === 'skip' || !c.complete) return null;
  return c.result === 'pass' ? 1 : c.result === 'block' ? 0 : 0.5;
}

function experienceScore(r, p) {
  const c = criterion(r, 'experience');
  const required = r.requirements?.experience_years_min;
  if (c.reason_code === 'experience-above-profile') return { score: Math.round((p.experience_years / required) * 100) / 100, basis: c.evidence };
  if (c.result === 'pass' && required != null && p.experience_years != null) return { score: 1, basis: `required ${required}+ years, profile ${p.experience_years}` };
  return { score: null, basis: 'experience requirement not stated' };
}

function geoFormatScore(r) {
  const known = ['geo', 'work_format'].map(n => criterion(r, n)).map(c => ({ c, s: criterionScore(c) })).filter(x => x.s != null);
  if (!known.length) return { score: null, basis: 'geo and work format unknown' };
  return { score: known.reduce((a, x) => a + x.s, 0) / known.length, basis: known.map(x => x.c.reason_code).join(', ') };
}

const SALARY_PARTIAL = new Set(['salary-range-overlaps-floor', 'salary-open-range']);
function salaryScore(r) {
  const c = criterion(r, 'salary');
  if (c.reason_code === 'salary-meets-floor') return { score: 1, basis: c.evidence };
  if (SALARY_PARTIAL.has(c.reason_code)) return { score: 0.5, basis: c.evidence };
  return { score: null, basis: c.reason_code };
}

// Skills come only from verified `skill` evidence (quotes found in the text) and the user's confirmed `skills`.
function skillScores(r, p) {
  const have = p.skills || [];
  const docs = r.snapshots || [r];
  const terms = { required: new Map(), optional: new Map() };
  for (const e of r.evaluation.evidence || []) {
    const d = docs.find(s => (s.snapshot_id || s.id) === e.snapshot_id);
    if (e.criterion !== 'skill' || !d || !terms[e.classification] || !quoteVerified(d, e)) continue;
    terms[e.classification].set(norm(e.term).toLowerCase(), e);
  }
  const score = kind => {
    const list = [...terms[kind].values()];
    if (!have.length) return { score: null, basis: 'profile skills not confirmed' };
    if (!list.length) return { score: null, basis: `no verified ${kind} skills` };
    const matched = list.filter(e => confirmedSkill(p, e));
    return { score: Math.round((matched.length / list.length) * 100) / 100, basis: `${matched.length}/${list.length}: ${list.map(e => (matched.includes(e) ? '+' : '-') + e.term).join(', ')}` };
  };
  return { mandatory_skills: score('required'), desirable_skills: score('optional') };
}

const tokens = s => new Set(norm(s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 2));
function similar(r, ex) {
  if (r.identity_keys?.includes(ex.opportunity_id) || r.opportunity_id === ex.opportunity_id) return true;
  const a = tokens(r.title), b = tokens(ex.title);
  if (!a.size || !b.size) return false;
  const jaccard = [...a].filter(t => b.has(t)).length / new Set([...a, ...b]).size;
  const sameCompany = r.company && ex.company && normCompany(r.company) === normCompany(ex.company);
  return jaccard >= (sameCompany ? 0.5 : 0.7);
}

// r: a result from stepEvaluate (opportunity + evaluation). examples: feedbackEffects().examples.
export function rankResult(r, p, examples = { positive: [], negative: [] }) {
  if (r.evaluation.decision === 'block') return null;
  const weights = setting(p, 'rank_weights');
  const skills = skillScores(r, p);
  const parts = {
    role: (c => ({ score: criterionScore(c), basis: c.reason_code }))(criterion(r, 'role')),
    mandatory_skills: skills.mandatory_skills,
    experience: experienceScore(r, p),
    geo_format: geoFormatScore(r),
    salary: salaryScore(r),
    desirable_skills: skills.desirable_skills,
  };
  const factors = FACTORS.map(f => ({ factor: f, weight: weights[f], ...parts[f] }));
  const known = factors.filter(f => f.score != null);
  const total = factors.reduce((a, f) => a + f.weight, 0);
  const knownWeight = known.reduce((a, f) => a + f.weight, 0);

  const positive = examples.positive.find(ex => similar(r, ex))?.id || null;
  const negative = examples.negative.find(ex => similar(r, ex))?.id || null;
  const points = setting(p, 'rank_feedback_points');
  const adjustment = (positive ? points : 0) - (negative ? points : 0);

  const base = knownWeight ? (100 * known.reduce((a, f) => a + f.weight * f.score, 0)) / knownWeight : null;
  const fit_score = base == null ? null : Math.max(0, Math.min(100, Math.round(base + adjustment)));
  const completeness = total ? Math.round((knownWeight / total) * 100) / 100 : 0;
  const readiness = r.evaluation.decision === 'needs_review' ? 'needs_review'
    : completeness >= setting(p, 'rank_min_completeness') ? 'ready' : 'needs_info';
  return { fit_score, completeness, readiness, unknown: factors.filter(f => f.score == null).map(f => f.factor), factors, feedback: { positive, negative, adjustment } };
}
