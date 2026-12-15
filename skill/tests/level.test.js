import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../scripts/filter.js';

const experience = (title, level = 'mid') => evaluate(
  { id: 'x', opportunity_id: 'src:hh:1', title, description: 'Требования: Vue.', source_id: 'hh', source_kind: 'platform', work_format: 'remote', published_at: '2026-12-14T00:00:00Z', requirements: {}, snapshots: [] },
  { schema_version: 1, experience_level: level }, new Date('2026-12-15T12:00:00Z'),
).criteria.find(c => c.criterion === 'experience');

test('a title that spans junior and the user level stays visible', () => {
  for (const title of ['Junior/Middle Frontend-разработчик', 'Frontend Developer (junior - middle)', 'Джун/мидл фронтенд-разработчик', 'Junior+/Middle Vue']) {
    assert.equal(experience(title).result, 'pass', title);
  }
  assert.equal(experience('Junior/Middle Frontend', 'senior').result, 'block', 'the range ends below the user level');
});

test('junior and intern titles alone are still hidden', () => {
  for (const title of ['Junior Frontend-разработчик', 'Junior+ Frontend Developer', 'Младший фронтенд-разработчик', 'Фронтенд-стажер', 'Frontend Intern']) assert.equal(experience(title).result, 'block', title);
  assert.equal(experience('Стажер / middle frontend').result, 'block');
});

test('heads, principals and staff engineers are out of reach for a middle developer', () => {
  for (const title of ['Head of Frontend (UI)', 'Главный Fullstack разработчик', 'Staff Software Engineer, Frontend', 'Staff Frontend UX Platform Engineer', 'Руководитель группы фронтенда']) {
    assert.equal(experience(title, 'junior').reason_code, 'seniority-above-profile', title);
  }
  assert.equal(experience('Frontend Developer (staff augmentation)', 'junior').result, 'pass');
});

test('a range counts by its upper level, unless it is open to juniors as well', () => {
  for (const title of ['Middle Frontend Developer', 'Middle+ Vue Developer', 'Junior/Middle/Senior Frontend']) assert.equal(experience(title, 'junior').result, 'pass', title);
  for (const title of ['Middle/Senior Vue Developer', 'Middle+ / Senior Frontend', 'Мидл/сеньор фронтенд', 'Senior Frontend Developer', 'Старший фронтенд-разработчик', 'Team Lead Frontend', 'Senior/Lead Frontend']) assert.equal(experience(title, 'junior').result, 'block', title);
  assert.equal(experience('Middle/Senior Vue Developer').result, 'pass', 'senior is one level above mid');
  assert.equal(experience('Team Lead Frontend').result, 'block');
});
