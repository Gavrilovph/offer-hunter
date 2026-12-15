import { assertValid } from './validate.js';

const asList = v => (v == null || v === '' ? [] : Array.isArray(v) ? v.map(String).filter(Boolean) : String(v).split(',').map(s => s.trim()).filter(Boolean));
const asBool = v => (v === true || v === false ? v : v == null || v === '' ? null : /^(yes|true|да|1)$/i.test(String(v).trim()));
const uniq = list => [...new Set(list)];

// Legacy field map (SKILL.md 8a and older profiles) -> current fields.
const LEGACY_MAP = {
  exclude_tech: 'user_blockers_tech',
  exclude_industries: 'user_blockers_global',
  exclude_docs: 'user_blockers_global',
  user_blockers: 'user_blockers_global',
  exclude_roles: 'role_exclusions',
  exclude_employers: 'employer_exclusions',
};

// Returns { profile, warnings }. Never drops user values: legacy fields are merged into current ones.
export function normalizeProfile(input) {
  const p = { schema_version: 1, ...input };
  const warnings = [];

  for (const [legacy, target] of Object.entries(LEGACY_MAP)) {
    if (p[legacy] == null) continue;
    p[target] = uniq([...asList(p[target]), ...asList(p[legacy])]);
    warnings.push(`legacy field "${legacy}" merged into "${target}"`);
    delete p[legacy];
  }
  for (const f of ['keywords', 'role_aliases', 'geo_exclusions', 'office_locations', 'core_stack', 'user_blockers_tech', 'user_blockers_global', 'role_exclusions', 'employer_exclusions', 'work_permit_countries', 'cover_letter_title_exclusions', 'skills']) {
    if (p[f] != null) p[f] = asList(p[f]);
  }
  // Free-text rules may contain commas, so a string is one rule, not a comma list.
  for (const f of ['semantic_rules', 'excluded_duties']) if (p[f] != null) p[f] = [].concat(p[f]).map(s => String(s).trim()).filter(Boolean);
  if (typeof p.geo_inclusions === 'string') p.geo_inclusions = /^(any|любые?|все)$/i.test(p.geo_inclusions.trim()) ? [] : asList(p.geo_inclusions);
  if (typeof p.work_format === 'string') p.work_format = asList(p.work_format.toLowerCase().replace(/\s*\/\s*/g, ','));
  for (const f of ['show_no_salary', 'salary_gross']) if (p[f] != null) p[f] = asBool(p[f]);
  if (typeof p.salary_currency === 'string') p.salary_currency = p.salary_currency.trim().toUpperCase().replace(/^RUR$/, 'RUB');
  if (p.vacancy_languages != null) p.vacancy_languages = uniq(asList(p.vacancy_languages).map(l => l.toLowerCase()));
  if (typeof p.english_level === 'string' && /^native$/i.test(p.english_level)) p.english_level = 'native';
  else if (typeof p.english_level === 'string') p.english_level = p.english_level.trim().toUpperCase();

  const tech = new Set((p.user_blockers_tech || []).map(s => s.toLowerCase()));
  const both = (p.user_blockers_global || []).filter(b => tech.has(b.toLowerCase()));
  if (both.length) warnings.push(`blockers in both global and tech lists act as global (block anywhere): ${both.join(', ')}`);

  assertValid('profile', p);
  if (p.timezone) new Intl.DateTimeFormat('en', { timeZone: p.timezone });
  for (const item of p.platforms || []) {
    if (!(typeof item === 'string' ? item.trim() : item.domains?.[0] || item.name || item.url)) throw new Error('platforms: missing domain or name');
  }
  if (Array.isArray(p.work_format) && p.work_format.some(x => !['office', 'hybrid', 'remote'].includes(x))) throw new Error('invalid work_format');
  for (const key of ['keywords', 'role_aliases', 'threads_queries', 'threads_accounts']) {
    if (p[key]) p[key] = uniq(p[key].map(s => s.trim()).filter(Boolean));
  }
  return { profile: p, warnings };
}
