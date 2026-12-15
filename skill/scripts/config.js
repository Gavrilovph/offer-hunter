import { readFileSync } from 'node:fs';

const DEFAULTS_URL = new URL('../config/defaults.json', import.meta.url);

export const DEFAULTS = Object.freeze(JSON.parse(readFileSync(DEFAULTS_URL, 'utf8')));

// Profile value if set (not null/undefined/''), otherwise the documented default.
export function setting(profile, key) {
  const v = profile?.[key];
  return v === undefined || v === null || v === '' ? DEFAULTS[key] : v;
}

export const PLATFORMS = JSON.parse(readFileSync(new URL('../config/platforms.json', import.meta.url), 'utf8')).platforms;
export const STATUS_RU = { checked: 'проверен', partial: 'проверен частично', unavailable: 'недоступен', unsupported: 'не поддерживает нужный поиск', not_checked: 'не проверен', not_scheduled: 'не по расписанию' };
