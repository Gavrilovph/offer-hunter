import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkText, hasNegation, isAboutCandidate } from '../scripts/claims.js';

const FACT = ['Разработал 80+ форм на Vue 3, половину с нуля. За три месяца заявки выросли на 35%.', 'Built 80+ Vue 3 forms, half of them from scratch. Requests grew 35% in three months.'];
const found = (text, { language = 'ru', sources = FACT, ...rest } = {}) => checkText(text, { sources, language, ...rest }).map(p => p.value);

test('a reworded fact passes in both languages', () => {
  for (const text of ['Сделал 80+ форм на Vue, половину – с нуля', 'За 3 месяца заявки выросли на 35%', 'Ближе всего мне работа с формами']) assert.deepEqual(found(text), [], text);
  for (const text of ['Shipped 80+ forms with Vue 3', 'In three months requests grew 35%']) assert.deepEqual(found(text, { language: 'en' }), [], text);
});

test('a foreign number, period or version is reported', () => {
  assert.deepEqual(found('Разработал 150 форм'), ['150']);
  assert.deepEqual(found('За три года заявки выросли на 35%'), ['3 years']);
  assert.deepEqual(found('Заявки выросли вдвое'), ['x2']);
  assert.deepEqual(found('3 года пишу на Vue', { sources: ['Vue 3'] }), ['3', '3 years']);
  assert.deepEqual(found('Пишу на Vue 4'), ['vue 4']);
});

test('a foreign technology is reported in Latin, lower case and Cyrillic', () => {
  assert.deepEqual(found('Делал формы на Vue и GraphQL'), ['graphql']);
  assert.deepEqual(found('Делал формы на реакте'), ['реакте']);
  assert.deepEqual(found('Built forms with docker', { language: 'en' }), ['docker']);
  assert.deepEqual(found('Built forms with Kubernetes and Figma', { language: 'en' }), ['kubernetes', 'figma']);
});

test('words that raise the role or the level need a source', () => {
  assert.deepEqual(found('Руководил разработкой форм'), ['руководил']);
  assert.deepEqual(found('Led the work on forms', { language: 'en' }), ['led']);
  assert.deepEqual(found('Глубокое знание Vue'), ['глубокое']);
  assert.deepEqual(found('Руководил разработкой', { sources: ['Руководил командой'] }), []);
});

test('the employer is an allowed name', () => {
  assert.deepEqual(found('Здравствуйте, команда Acme!', { sources: [] }), ['acme']);
  assert.deepEqual(found('Здравствуйте, команда Acme!', { sources: [], allowed: ['Acme'] }), []);
});

test('statements about the candidate and negation are recognized', () => {
  for (const t of ['Я знаю Docker', 'У меня большой опыт', 'Понимаю SSR', 'I have shipped it', 'My experience fits']) assert.ok(isAboutCandidate(t), t);
  for (const t of ['Буду рад обсудить задачи', 'I look forward to talking']) assert.ok(!isAboutCandidate(t), t);
  assert.ok(hasNegation('С нуля не писал'));
  assert.ok(!hasNegation('Писал с нуля'));
});
