import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, precheck } from '../scripts/filter.js';
import { assessmentHash, indexAssessments } from '../scripts/assessment.js';
import { norm } from '../scripts/text.js';
import { SEARCH_CASES } from './fixtures/search-cases.js';
import { now, sample } from './fixtures/replay.js';

test('the labelled set covers all seven planned groups', () => {
  for (const [group, min] of Object.entries({ match: 10, role: 10, tech: 10, location: 8, origin: 8, missing: 7, history: 7 })) {
    assert.ok(SEARCH_CASES.filter(tc => tc.group === group).length >= min, group);
  }
});

for (const [i, tc] of SEARCH_CASES.entries()) {
  test('label ' + (i+1) + ' ' + tc.group + ' → ' + tc.expected, () => {
    const { o, p, a } = sample(tc);
    if (tc.expected !== 'block') assert.equal(precheck(o, p, now), false);
    const result = evaluate(o, p, now, a);
    assert.equal(result.decision, tc.expected, JSON.stringify(result));
    if (tc.expected === 'block') assert.equal(result.blocked_reason, tc.reason);
    if (tc.expected === 'needs_review') assert.ok(result.review_reasons.includes(tc.reason), tc.reason);
    if (tc.expected === 'pass') assert.ok(result.criteria.some(c => c.result === 'pass' && c.reason_code === tc.reason), tc.reason);
    if (!tc.text?.trim()) return assert.deepEqual([tc.allowed_quotes, result.evidence], [[], []]);
    assert.ok(result.evidence.length);
    for (const e of result.evidence) {
      assert.ok(tc.allowed_quotes.includes(e.quote), e.quote);
      assert.ok(tc.text.includes(e.quote));
    }
    if (['role-mismatch', 'blocker-tech:SAP', 'RU-only', 'language-required:de'].includes(tc.reason)) {
      const decisive = result.criteria.find(c => c.reason_code === tc.reason);
      assert.ok(tc.allowed_quotes.some(q => norm(decisive.evidence).includes(norm(q))), decisive.evidence);
    }
  });
}

test('changing profile or contents invalidates an assessment', () => {
  const { o, p, a } = sample(SEARCH_CASES[0]);
  assert.equal(evaluate(o, p, now).decision, 'needs_review');
  assert.equal(evaluate(o, { ...p, skills: ['Scala'] }, now, a).decision, 'needs_review');
  o.snapshots[0].description += ' new requirement';
  assert.ok(evaluate(o, p, now, a).review_reasons.includes('assessment-stale'));
});

test('missing and unrelated evidence does not block an opportunity', () => {
  const { o, p, a } = sample(SEARCH_CASES[0]);
  for (const quote of ['', 'not present']) {
    const evidence = [{ ...a.evidence[0], classification: 'mismatch', quote }];
    assert.equal(evaluate(o, p, now, { ...a, role: 'mismatch', evidence }).decision, 'needs_review');
  }
});

test('a second snapshot can close a vacancy', () => {
  const { o, p } = sample(SEARCH_CASES[0]);
  o.snapshots.push({ ...o.snapshots[0], availability: { closed_signal: true, page_status: 'ok' } });
  assert.equal(evaluate(o, p, now).blocked_reason, 'freshness-closed');
});

test('role and requirements each need body evidence, required skills need confirmation', () => {
  const { o, p, a } = sample({ text: 'Ищем аналитика со знанием Kafka', assessment: {} });
  const [role, requirements] = a.evidence;
  for (const evidence of [[role], [{ ...role, classification: 'mismatch', quote: o.title }, requirements],
    [role, { ...requirements, quote: 'а' }]]) {
    assert.equal(evaluate(o, p, now, { ...a, role: evidence[0].classification, evidence }).decision, 'needs_review');
  }
  a.evidence.push({ ...role, criterion: 'skill', term: 'Kafka', classification: 'required' });
  assert.ok(evaluate(o, p, now, a).review_reasons.includes('skill-unconfirmed:Kafka'));
  p.skills = ['Kafka'];
  assert.equal(evaluate(o, p, now, { ...a, input_hash: assessmentHash(o, p) }).decision, 'pass');
});

test('a skill phrase can cite its exact profile form without changing the body quote', () => {
  const { o, p, a } = sample({ text: 'Опыт сбора требований и проектирования API', assessment: {},
    profile: { skills: ['сбор требований', 'проектирование API', 'SQL'] } });
  for (const [term, profile_term] of [['сбора требований', 'сбор требований'], ['проектирования API', 'проектирование API']]) {
    a.evidence.push({ ...a.evidence[0], criterion: 'skill', classification: 'required', term, profile_term });
  }
  indexAssessments({ schema_version: 1, assessments: [a] }, [o]);
  assert.equal(evaluate(o, p, now, a).decision, 'pass');
  for (const bad of ['SQL', 'придуманный навык']) {
    a.evidence.at(-1).profile_term = bad;
    assert.equal(evaluate(o, p, now, a).decision, 'needs_review');
  }
});

test('a repeated origin check with unchanged facts does not invalidate the assessment', () => {
  const { o, p, a } = sample({ text: 'Системный анализ и SQL', raw: { origin: { url: 'https://example.org/job', page_status: 'ok' } }, assessment: {} });
  o.snapshots[0].origin.verified_at = now.toISOString();
  assert.equal(assessmentHash(o, p), a.input_hash);
  o.snapshots[0].origin.closed_signal = true;
  assert.notEqual(assessmentHash(o, p), a.input_hash);
});

test('a mirror without an original has unknown fit and no unsupported language evidence', () => {
  const { o, p, a } = sample({ text: 'Сбор требований и моделирование процессов в BPMN.', assessment: {},
    raw: { is_aggregator: true, origin: { url: null } }, profile: { vacancy_languages: ['ru', 'en'] } });
  const assessment = { ...a, role: 'unknown', requirements: 'unknown', evidence: [] };
  const result = evaluate(o, p, now, assessment);
  assert.equal(result.decision, 'needs_review');
  assert.ok(result.review_reasons.includes('origin-not-found'));
  assert.ok(result.review_reasons.includes('language-unknown'));
  assert.ok(!result.review_reasons.includes('assessment-invalid'));
  assessment.evidence.push({ snapshot_id: o.id, criterion: 'language', term: 'ru', classification: 'unknown', quote: 'Сбор требований' });
  assert.ok(evaluate(o, p, now, assessment).review_reasons.includes('assessment-invalid'));
});
