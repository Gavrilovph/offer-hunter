import { setting, DEFAULTS } from './config.js';

const DAY = 86400000;

// Threshold per source kind; each falls back to its own documented default.
export function thresholdDays(vacancy, profile) {
  if (vacancy.source_kind === 'telegram') return setting(profile, 'telegram_vacancy_max_age_days');
  if (vacancy.source_kind === 'threads') return setting(profile, 'threads_vacancy_max_age_days');
  return setting(profile, 'max_vacancy_age_days');
}

const ageDays = (iso, now) => Math.floor((now.getTime() - Date.parse(iso)) / DAY);
const isFuture = (iso, now) => Date.parse(iso) - now.getTime() > DEFAULTS.future_date_tolerance_minutes * 60000;

// age_status: fresh | stale | unknown | invalid — derived only from publication evidence.
//   published_at      — vacancy publication date (authoritative).
//   source_posted_at  — repost date: a lower bound of age. Old repost => stale; recent repost => unknown.
//   updated_at        — employer refresh; never proof of a new publication.
//   discovered_at / verified_at — our own timestamps; never used for age.
// availability_status: active | closed | unknown | unavailable — independent from age.
export function assessFreshness(vacancy, profile, now = new Date()) {
  const threshold = thresholdDays(vacancy, profile);
  const result = { age_status: 'unknown', age_days: null, age_basis: null, threshold_days: threshold, availability_status: 'unknown', reasons: [] };

  const pubIssue = vacancy.date_issues?.find(i => i.field === 'published_at' || i.field === 'posted_date');
  if (vacancy.published_at) {
    if (isFuture(vacancy.published_at, now)) {
      Object.assign(result, { age_status: 'invalid', age_basis: 'published_at' });
      result.reasons.push(`published_at ${vacancy.published_at} is in the future`);
    } else {
      const age = ageDays(vacancy.published_at, now);
      Object.assign(result, { age_days: age, age_basis: 'published_at', age_status: age <= threshold ? 'fresh' : 'stale' });
      result.reasons.push(`${age} days since publication (threshold ${threshold})`);
    }
  } else if (pubIssue) {
    result.age_status = 'invalid';
    result.reasons.push(`unparseable ${pubIssue.field}: ${pubIssue.value}`);
  } else if (vacancy.source_posted_at) {
    if (isFuture(vacancy.source_posted_at, now)) {
      result.age_status = 'invalid';
      result.reasons.push(`source_posted_at ${vacancy.source_posted_at} is in the future`);
    } else {
      const age = ageDays(vacancy.source_posted_at, now);
      result.age_basis = 'source_posted_at';
      result.age_days = age;
      result.age_status = age > threshold ? 'stale' : 'unknown';
      result.reasons.push(age > threshold
        ? `repost is ${age} days old, so the vacancy is at least that old (threshold ${threshold})`
        : `only a repost date (${age} days); original publication date unknown`);
    }
  } else {
    result.reasons.push('no publication date (discovered_at / verified_at are not publication dates)');
  }
  if (vacancy.updated_at && result.age_status !== 'fresh') result.reasons.push(`updated_at ${vacancy.updated_at} is a refresh, not a publication`);

  const { closed_signal, page_status } = vacancy.availability || {};
  if (closed_signal === true) result.availability_status = 'closed';
  else if (page_status === 'ok') result.availability_status = 'active';
  else if (page_status === 'not_found' || page_status === 'error') {
    result.availability_status = 'unavailable';
    result.reasons.push('page not reachable now; this is not proof of closure');
  }
  return result;
}

// Pending invitations / manual items: one threshold `pending_item_max_age_days`.
export function assessPendingItem(item, profile, now = new Date()) {
  const threshold = setting(profile, 'pending_item_max_age_days');
  const ref = item.received_date || item.noted_date || null;
  if (!ref) return { age_status: 'unknown', threshold_days: threshold, reason: 'дата не указана — возможно устарело' };
  const ms = Date.parse(ref);
  if (Number.isNaN(ms)) return { age_status: 'invalid', threshold_days: threshold, reason: 'дата не читается: ' + String(ref) };
  if (ms - now.getTime() > DEFAULTS.future_date_tolerance_minutes * 60000) return { age_status: 'invalid', threshold_days: threshold, reason: 'дата в будущем: ' + String(ref) };
  const age = Math.floor((now.getTime() - ms) / DAY);
  return age > threshold
    ? { age_status: 'stale', age_days: age, threshold_days: threshold, reason: `${age} дней с момента получения (порог ${threshold})` }
    : { age_status: 'fresh', age_days: age, threshold_days: threshold, reason: `${age} дней` };
}

export const AGE_LABELS_RU = { fresh: 'актуальна', stale: 'вероятно устарела', unknown: 'неизвестно', invalid: 'дата некорректна' };
export const AVAILABILITY_LABELS_RU = { active: 'открыта', closed: 'закрыта', unknown: 'не проверялась', unavailable: 'страница недоступна' };
