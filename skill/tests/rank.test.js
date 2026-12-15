import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankResult, FACTORS } from '../scripts/rank.js';

const C = (criterion, result = 'pass', reason_code = 'ok', extra = {}) => ({ criterion, result, reason_code, complete: true, evidence: null, ...extra });
const DESCRIPTION = 'Требования: SQL, BPMN, Java. Будет плюсом: Kafka.';
const ev = (term, classification, quote = term) => ({ snapshot_id: 'hh_1', criterion: 'skill', term, classification, quote });
const FULL_EVIDENCE = [ev('SQL', 'required'), ev('BPMN', 'required'), ev('Kafka', 'optional')];

function R({ decision = 'pass', crit = {}, requirements = { experience_years_min: 3 }, evidence = FULL_EVIDENCE, title = 'Системный аналитик', company = 'Acme', id = 'src:hh:1' } = {}) {
  const criteria = {
    role: C('role', 'pass', 'role-match'), experience: C('experience', 'pass', 'experience-ok'),
    geo: C('geo', 'pass', 'geo-ok'), work_format: C('work_format', 'pass', 'work-format-match'),
    salary: C('salary', 'pass', 'salary-meets-floor', { evidence: '250000 RUB/month' }), ...crit,
  };
  return {
    opportunity_id: id, identity_keys: [id], title, company, requirements,
    snapshots: [{ id: 'hh_1', title, description: DESCRIPTION }],
    evaluation: { decision, evidence, criteria: Object.values(criteria) },
  };
}
const P = { experience_years: 5, skills: ['SQL', 'BPMN', 'Kafka'] };
const factor = (rank, f) => rank.factors.find(x => x.factor === f);

test('all factors known and fitting: fit 100, completeness 1, ready; factors in fixed order with default weights', () => {
  const r = rankResult(R(), P);
  assert.equal(r.fit_score, 100);
  assert.equal(r.completeness, 1);
  assert.equal(r.readiness, 'ready');
  assert.deepEqual(r.factors.map(f => [f.factor, f.weight]), [['role', 25], ['mandatory_skills', 30], ['experience', 15], ['geo_format', 15], ['salary', 10], ['desirable_skills', 5]]);
  assert.deepEqual(r.factors.map(f => f.factor), FACTORS);
});

test('unknown is not a misfit: missing skills evidence lowers completeness, not fit', () => {
  const r = rankResult(R({ evidence: [] }), P);
  assert.equal(r.fit_score, 100);
  assert.equal(r.completeness, 0.65);
  assert.deepEqual(r.unknown, ['mandatory_skills', 'desirable_skills']);
});

test('high fit with low completeness is never ready', () => {
  const r = rankResult(R({ evidence: [], crit: { salary: C('salary', 'pass', 'no-salary-allowed') } }), P);
  assert.equal(r.fit_score, 100);
  assert.equal(r.completeness, 0.55);
  assert.equal(r.readiness, 'needs_info');
});

test('needs_review decision stays needs_review whatever the score; blocked is not ranked', () => {
  assert.equal(rankResult(R({ decision: 'needs_review' }), P).readiness, 'needs_review');
  assert.equal(rankResult(R({ decision: 'block' }), P), null);
});

test('skills: share of verified required skills the user confirmed', () => {
  const r = rankResult(R({ evidence: [ev('SQL', 'required'), ev('Java', 'required'), ev('Kafka', 'optional')] }), P);
  assert.equal(factor(r, 'mandatory_skills').score, 0.5);
  assert.equal(factor(r, 'mandatory_skills').basis, '1/2: +SQL, -Java');
  assert.equal(r.fit_score, Math.round((25 + 30 * 0.5 + 15 + 15 + 10 + 5) / 100 * 100));
});

test('skills: an evidence quote not found in the text is ignored (stays unknown)', () => {
  const r = rankResult(R({ evidence: [ev('Scala', 'required', 'опыт Scala от 3 лет')] }), P);
  assert.equal(factor(r, 'mandatory_skills').score, null);
});

test('skills: without user-confirmed skills nothing is inferred', () => {
  const r = rankResult(R(), { experience_years: 5 });
  assert.equal(factor(r, 'mandatory_skills').score, null);
  assert.equal(factor(r, 'mandatory_skills').basis, 'profile skills not confirmed');
});

test('experience above profile scores proportionally; requirement not stated is unknown', () => {
  const above = R({ decision: 'needs_review', requirements: { experience_years_min: 10 }, crit: { experience: C('experience', 'review', 'experience-above-profile', { evidence: 'required 10+ years, profile 5' }) } });
  assert.equal(factor(rankResult(above, P), 'experience').score, 0.5);
  assert.equal(factor(rankResult(R({ requirements: {} }), P), 'experience').score, null);
});

test('geo/format: average of known parts; salary overlapping the floor is partial', () => {
  const r = rankResult(R({ crit: { work_format: C('work_format', 'review', 'format-not-stated', { complete: false }), salary: C('salary', 'review', 'salary-range-overlaps-floor') } }), P);
  assert.equal(factor(r, 'geo_format').score, 1);
  assert.equal(factor(r, 'salary').score, 0.5);
});

test('weights and readiness threshold are configurable in the profile', () => {
  const weights = { role: 50, mandatory_skills: 0, experience: 0, geo_format: 0, salary: 50, desirable_skills: 0 };
  const r = rankResult(R({ crit: { salary: C('salary', 'review', 'salary-open-range') } }), { ...P, rank_weights: weights, rank_min_completeness: 1 });
  assert.equal(r.fit_score, 75);
  assert.equal(r.readiness, 'ready');
});

test('feedback examples shift the score by rank_feedback_points, capped at 0..100', () => {
  const examples = {
    positive: [{ id: 'fb-1', opportunity_id: 'src:hh:9', title: 'Ведущий системный аналитик', company: 'ACME LLC' }],
    negative: [{ id: 'fb-2', opportunity_id: 'src:hh:8', title: 'Бизнес-аналитик 1С', company: 'Other' }],
  };
  const pos = rankResult(R({ evidence: [ev('SQL', 'required'), ev('Java', 'required')] }), P, examples);
  assert.deepEqual(pos.feedback, { positive: 'fb-1', negative: null, adjustment: 5 });
  const neg = rankResult(R({ title: 'Бизнес-аналитик 1С', company: 'Someone' }), P, examples);
  assert.deepEqual(neg.feedback, { positive: null, negative: 'fb-2', adjustment: -5 });
  assert.equal(neg.fit_score, 95);
  assert.equal(rankResult(R(), P, examples).fit_score, 100, 'cap at 100');
});
