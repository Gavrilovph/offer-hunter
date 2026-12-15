import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSalary } from '../scripts/salary.js';

const P = { salary_floor: 300000, salary_currency: 'RUB', salary_period: 'month' };
const S = (min, max, currency = 'RUB', period = 'month', gross = null) => ({ min, max, currency, period, gross });

test('no floor -> skip', () => assert.equal(checkSalary(S(1, 2), {}).result, 'skip'));
test('below floor -> block', () => assert.equal(checkSalary(S(50000, 50000), P).reason_code, 'salary-below-floor'));
test('min at floor -> pass (inclusive)', () => assert.equal(checkSalary(S(300000, null), P).result, 'pass'));
test('range overlapping floor -> review', () => assert.equal(checkSalary(S(200000, 350000), P).reason_code, 'salary-range-overlaps-floor'));
test('"до" only above floor -> review open range', () => assert.equal(checkSalary(S(null, 400000), P).reason_code, 'salary-open-range'));
test('year -> month conversion', () => assert.equal(checkSalary(S(4800000, null, 'RUB', 'year'), P).result, 'pass'));
test('hour period is not comparable -> review', () => assert.equal(checkSalary(S(2000, 3000, 'RUB', 'hour'), P).reason_code, 'pay-period-not-comparable'));
test('unknown period -> review', () => assert.equal(checkSalary(S(400000, null, 'RUB', null), P).reason_code, 'pay-period-unknown'));
test('unknown currency -> review', () => assert.equal(checkSalary(S(400000, null, null), P).reason_code, 'salary-currency-unknown'));
test('profile without currency -> review', () => assert.equal(checkSalary(S(400000, null), { salary_floor: 300000 }).reason_code, 'profile-currency-missing'));
test('net vs gross differs -> review', () => assert.equal(checkSalary(S(400000, null, 'RUB', 'month', false), { ...P, salary_gross: true }).reason_code, 'tax-basis-differs'));
test('no FX rates -> review, never a built-in rate', () => assert.equal(checkSalary(S(5000, null, 'USD'), P).reason_code, 'fx-rate-unavailable'));

test('FX from profile with date and source in detail', () => {
  const r = checkSalary(S(4000, null, 'USD'), { ...P, fx_rates: { date: '2026-12-09', source: 'cbr.ru', base: 'RUB', rates: { USD: 90 } } });
  assert.equal(r.result, 'pass');
  assert.match(r.detail, /2026-12-09, cbr\.ru/);
});

test('no salary: show_no_salary false blocks, default passes', () => {
  assert.equal(checkSalary(null, { ...P, show_no_salary: false }).reason_code, 'no-salary');
  assert.equal(checkSalary(null, P).result, 'pass');
});

test('invalid ranges and negative FX cannot reject or accept a salary', () => {
  assert.equal(checkSalary(S(400000, 200000), P).result, 'review');
  const profile = { ...P, fx_rates: { base: 'RUB', date: '2026-12-10', rates: { USD: -20 } } };
  assert.equal(checkSalary(S(100, 200, 'USD'), profile).result, 'review');
  assert.equal(checkSalary(null, { show_no_salary: false }).result, 'block');
});
