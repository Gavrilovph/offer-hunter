import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../scripts/filter.js';
import { assessmentHash } from '../scripts/assessment.js';

const NOW = new Date('2026-12-15T12:00:00Z');
const PROFILE = { schema_version: 1, job_title: 'Frontend-разработчик', core_stack: ['Vue', 'Vue.js'], user_blockers_tech: ['React', 'Angular'] };
const vacancy = (title, description) => ({ id: 'hh_1', opportunity_id: 'src:hh:1', title, description, source_id: 'hh', source_kind: 'platform', work_format: 'remote', published_at: '2026-12-14T00:00:00Z', requirements: {}, snapshots: [] });
const note = (o, profile, classification, quote) => ({ opportunity_id: o.opportunity_id, input_hash: assessmentHash(o, profile), role: 'match', requirements: 'unknown', summary: 'x',
  evidence: [{ snapshot_id: o.id, criterion: 'role', classification: 'match', quote }, { snapshot_id: o.id, criterion: 'tech_blocker', classification, term: 'React', quote }] });
const check = (o, profile = PROFILE, assessment) => evaluate(o, profile, NOW, assessment).criteria.find(c => c.criterion === 'tech_blockers');

test('a blocked technology without the main stack still hides the vacancy', () => {
  for (const o of [
    vacancy('React-разработчик', 'Требования: обязателен опыт React от 2 лет.'),
    vacancy('Frontend-разработчик', 'Требования: React, Redux, TypeScript.'),
    vacancy('React разработчик', null),
    vacancy('React-разработчик', 'Требования: React. Vue будет плюсом.'),
  ]) assert.equal(check(o).result, 'block', o.title + o.description);
});

test('a vacancy that also asks for the main stack is never hidden by a blocked technology', () => {
  for (const o of [
    vacancy('Frontend-разработчик (Vue/React)', 'Требования: опыт с Vue или React от 2 лет.'),
    vacancy('Frontend Developer', 'Must have: experience with React, Vue, or Angular.'),
    vacancy('Vue/React разработчик', null),
    vacancy('Frontend-разработчик', 'Обязателен опыт React и Vue.'),
  ]) assert.equal(check(o).result, 'review', o.title + o.description);
});

test('the assessment settles an alternative, but cannot hide a vacancy with the main stack', () => {
  const o = vacancy('Frontend-разработчик', 'Требования: опыт с Vue или React от 2 лет.');
  const quote = 'опыт с Vue или React от 2 лет';
  assert.equal(check(o, PROFILE, note(o, PROFILE, 'optional', quote)).result, 'pass');
  assert.equal(check(o, PROFILE, note(o, PROFILE, 'required', quote)).result, 'review');
});

test('a mention of the main stack that the assessment reads as optional does not protect the vacancy', () => {
  const mention = 'Curious or has worked on other frontend stacks like Vue or Angular.';
  const read = (o, classification) => {
    const a = note(o, PROFILE, 'required', 'Proficiency in building web applications using TypeScript and React');
    return { ...a, evidence: [...a.evidence, { snapshot_id: o.id, criterion: 'skill', classification, term: 'Vue', quote: mention }] };
  };
  const o = vacancy('Frontend Engineer', `What You'll Do\nCreate intuitive interfaces.\nWhat You'll Bring\nProficiency in building web applications using TypeScript and React\n${mention}`);
  assert.equal(check(o, PROFILE, note(o, PROFILE, 'required', 'Proficiency in building web applications using TypeScript and React')).result, 'review', 'not read: stays visible');
  assert.equal(check(o, PROFILE, read(o, 'required')).result, 'review');
  assert.equal(check(o, PROFILE, read(o, 'optional')).result, 'block');
  const asked = vacancy('Frontend Engineer', `${o.description}\nMust have: experience with Vue.`);
  assert.equal(check(asked, PROFILE, read(asked, 'optional')).result, 'review', 'a direct requirement always wins');
});

test('without a main stack the rule works as before', () => {
  const { core_stack, ...profile } = PROFILE;
  assert.equal(check(vacancy('Frontend-разработчик (Vue/React)', 'Требования: опыт с Vue или React.'), profile).result, 'block');
});
