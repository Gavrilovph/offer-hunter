import { setting } from './config.js';

// Converts an amount between currencies only with a confirmed rate from the profile:
// fx_rates: { date: "YYYY-MM-DD", source: "...", base: "RUB", rates: { USD: 90.5, EUR: 98.1 } }
// where rates[X] = amount of `base` for 1 unit of X. No built-in or fallback rates.
function convert(amount, from, to, fx) {
  if (from === to) return { amount };
  if (!fx?.rates || !fx.base || !fx.date) return { error: 'fx-rate-unavailable' };
  const toBase = from === fx.base ? 1 : fx.rates[from];
  const fromBase = to === fx.base ? 1 : fx.rates[to];
  if (![toBase, fromBase].every(x => Number.isFinite(x) && x > 0) || !Number.isFinite(Date.parse(fx.date))) return { error: 'fx-rate-unavailable' };
  return { amount: (amount * toBase) / fromBase, fx: { date: fx.date, source: fx.source || null } };
}

// Only exact period conversions; hour/day/project need working-time assumptions we do not make.
function toPeriod(amount, from, to) {
  if (from === to) return amount;
  if (from === 'year' && to === 'month') return amount / 12;
  if (from === 'month' && to === 'year') return amount * 12;
  return null;
}

// Result: { result: 'pass' | 'block' | 'review' | 'skip', reason_code, detail }
export function checkSalary(salary, profile) {
  const floor = profile.salary_floor;
  if (floor == null && (profile.show_no_salary !== false || salary?.min != null || salary?.max != null)) return { result: 'skip', reason_code: 'no-salary-floor' };
  const showNoSalary = setting(profile, 'show_no_salary') !== false;
  if (!salary || (salary.min == null && salary.max == null)) {
    return showNoSalary ? { result: 'pass', reason_code: 'no-salary-allowed' } : { result: 'block', reason_code: 'no-salary' };
  }
  if (salary.min != null && salary.max != null && salary.min > salary.max) return { result: 'review', reason_code: 'salary-invalid' };
  const wantCurrency = profile.salary_currency;
  const wantPeriod = profile.salary_period || 'month';
  if (!wantCurrency) return { result: 'review', reason_code: 'profile-currency-missing' };
  if (!salary.currency) return { result: 'review', reason_code: 'salary-currency-unknown' };
  if (!salary.period) return { result: 'review', reason_code: 'pay-period-unknown', detail: `vacancy period unknown; floor is per ${wantPeriod}` };
  if (profile.salary_gross != null && salary.gross != null && profile.salary_gross !== salary.gross) {
    return { result: 'review', reason_code: 'tax-basis-differs', detail: `floor is ${profile.salary_gross ? 'gross' : 'net'}, vacancy is ${salary.gross ? 'gross' : 'net'}` };
  }

  const norm = v => {
    if (v == null) return { value: null };
    const p = toPeriod(v, salary.period, wantPeriod);
    if (p == null) return { error: 'pay-period-not-comparable' };
    const c = convert(p, salary.currency, wantCurrency, profile.fx_rates);
    return c.error ? { error: c.error } : { value: c.amount, fx: c.fx };
  };
  const lo = norm(salary.min), hi = norm(salary.max);
  const error = lo.error || hi.error;
  if (error) return { result: 'review', reason_code: error, detail: `${salary.currency}/${salary.period} vs ${wantCurrency}/${wantPeriod}` };
  const fx = lo.fx || hi.fx;
  const detail = `${Math.round(lo.value ?? 0)}–${hi.value != null ? Math.round(hi.value) : '∞'} ${wantCurrency}/${wantPeriod} vs floor ${floor}` + (fx ? ` (FX ${fx.date}${fx.source ? ', ' + fx.source : ''})` : '');

  if (hi.value != null && hi.value < floor) return { result: 'block', reason_code: 'salary-below-floor', detail };
  if (lo.value != null && lo.value >= floor) return { result: 'pass', reason_code: 'salary-meets-floor', detail };
  if (lo.value != null && hi.value != null) return { result: 'review', reason_code: 'salary-range-overlaps-floor', detail };
  return { result: 'review', reason_code: 'salary-open-range', detail };
}
