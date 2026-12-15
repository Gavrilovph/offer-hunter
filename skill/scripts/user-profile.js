// The user's profile: search settings, confirmed facts and contacts in <data_dir>/profile.
// JSON input is read from stdin, so personal data does not end up in temporary files or the process list.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertRegistry, confirmedSkillNames, confirmItems, emptyRegistry, experienceYears, importDraft, openQuestions, rejectItems, statusOf, updateItem, usable, CONFIRMABLE } from './facts.js';
import { normalizeProfile } from './profile.js';
import { appendRule, same } from './rules-log.js';
import { hasState } from './state.js';
import { readJson, sha256, writeJson } from './storage.js';
import { assertValid, loadSchema } from './validate.js';

export const INTERVIEW = Object.freeze(readJson(fileURLToPath(new URL('../config/interview.json', import.meta.url))));
const NEXT_QUESTIONS = 2;
// Computed from confirmed facts or from history, never typed in.
const DERIVED = ['schema_version', 'skills', 'experience_years', 'history', 'force_discovery'];

const fileOf = (dataDir, name) => join(dataDir, 'profile', `${name}.json`);
const load = (dataDir, name, fallback) => (existsSync(fileOf(dataDir, name)) ? readJson(fileOf(dataDir, name)) : fallback);
export const loadSearch = dataDir => normalizeProfile(load(dataDir, 'search', {})).profile;
export const loadFacts = dataDir => assertRegistry(load(dataDir, 'facts', emptyRegistry()));
const saveFacts = (dataDir, registry) => writeJson(fileOf(dataDir, 'facts'), registry);

// The settings with the patch on top. `undefined` removes a setting.
function patched(dataDir, patch) {
  const known = loadSchema('profile').properties;
  const wrong = Object.keys(patch).filter(k => !Object.hasOwn(known, k) || DERIVED.includes(k));
  if (wrong.length) throw new Error(`not a search setting: ${wrong.join(', ')}`);
  return normalizeProfile(Object.fromEntries(Object.entries({ ...loadSearch(dataDir), ...patch }).filter(([, v]) => v !== undefined)));
}

// The only way to change the search settings. The old value goes to rules.jsonl first, so every change can be undone.
export function changeSearch(dataDir, patch, { by = 'direct', ref } = {}, now = new Date()) {
  const before = loadSearch(dataDir), { profile, warnings } = patched(dataDir, patch);
  const changes = Object.keys(patch).filter(k => !same(before[k], profile[k])).map(k => ({ setting: k, from: before[k], to: profile[k] }));
  const rule = changes.length ? appendRule(dataDir, { type: 'change', by, ...(ref ? { ref } : {}), changes }, now).id : null;
  writeJson(fileOf(dataDir, 'search'), profile);
  return { saved: Object.keys(patch), rule, warnings };
}
export const setSearch = (dataDir, patch) => changeSearch(dataDir, patch);

export function setContacts(dataDir, patch) {
  writeJson(fileOf(dataDir, 'contacts'), assertValid('contacts', { schema_version: 1, ...load(dataDir, 'contacts', {}), ...patch }));
  return { saved: Object.keys(patch) };
}

export function importFile(dataDir, draft, now) {
  const sources = (draft.sources || []).map(({ file, kind }) => ({ file: basename(file), kind, sha256: sha256(readFileSync(file)) }));
  const { registry, ...result } = importDraft(loadFacts(dataDir), { ...draft, sources }, { now });
  saveFacts(dataDir, registry);
  return result;
}

export function confirm(dataDir, ids, now) {
  saveFacts(dataDir, confirmItems(loadFacts(dataDir), ids, now));
  return { confirmed: ids };
}
export function reject(dataDir, ids, now) {
  saveFacts(dataDir, rejectItems(loadFacts(dataDir), ids, now));
  return { rejected: ids };
}
export function update(dataDir, id, patch) {
  saveFacts(dataDir, updateItem(loadFacts(dataDir), id, patch));
  return { updated: id, status: 'needs confirmation' };
}

export function listItems(dataDir, status) {
  const registry = loadFacts(dataDir);
  const view = ({ confirmed, rejected_at, ...item }) => ({ ...item, status: statusOf({ confirmed, rejected_at, ...item }) });
  return {
    ...Object.fromEntries(CONFIRMABLE.map(k => [k, registry[k].map(view).filter(x => !status || x.status === status)])),
    never_claim: registry.never_claim,
    questions: openQuestions(registry),
  };
}

// Where the setup stands. Derived from the saved data, so any session can continue it.
export function profileStatus(dataDir) {
  const registry = loadFacts(dataDir);
  const search = loadSearch(dataDir);
  const open = INTERVIEW.questions.filter(q => !q.fields.every(f => Object.hasOwn(search, f)));
  const facts = { proposed: 0, changed: 0, confirmed: 0, rejected: 0 };
  for (const x of CONFIRMABLE.flatMap(k => registry[k])) facts[statusOf(x)]++;
  const missing = [
    open.length && `answers: ${open.map(q => q.id).join(', ')}`,
    !usable(registry, 'roles').length && 'a confirmed role',
    !usable(registry, 'skills').length && 'a confirmed skill',
  ].filter(Boolean);
  return {
    ready: !missing.length, missing, facts, fact_questions: openQuestions(registry),
    settings: { answered: INTERVIEW.questions.length - open.length, total: INTERVIEW.questions.length, open: open.map(q => q.id), next: open.slice(0, NEXT_QUESTIONS) },
    contacts_saved: existsSync(fileOf(dataDir, 'contacts')),
  };
}

// Settings plus confirmed skills and experience. No contacts and no resume text.
function withFacts(dataDir, patch, now) {
  const registry = loadFacts(dataDir);
  return normalizeProfile({ ...patched(dataDir, patch).profile, skills: confirmedSkillNames(registry), experience_years: experienceYears(registry, now) });
}
export const searchProfile = (dataDir, now, patch = {}) => withFacts(dataDir, patch, now).profile;

// The only profile a run sees: it is copied into the run and does not change until the run is finished.
export function writeSnapshot(dataDir, runDir, now) {
  const { ready, missing } = profileStatus(dataDir);
  if (!ready) throw new Error(`profile is not ready: ${missing.join('; ')}`);
  if (!hasState(runDir)) throw new Error(`${runDir} is not a run directory`);
  const { profile, warnings } = withFacts(dataDir, {}, now);
  writeJson(join(runDir, 'profile.snapshot.json'), profile);
  return { skills: profile.skills.length, experience_years: profile.experience_years, warnings };
}

const stdin = () => JSON.parse(readFileSync(0, 'utf8'));
const COMMANDS = {
  status: dir => profileStatus(dir),
  items: (dir, [status]) => listItems(dir, status),
  import: (dir, _, now) => importFile(dir, stdin(), now),
  update: (dir, [id]) => update(dir, id, stdin()),
  confirm: (dir, ids, now) => confirm(dir, ids, now),
  reject: (dir, ids, now) => reject(dir, ids, now),
  set: dir => setSearch(dir, stdin()),
  contacts: dir => setContacts(dir, stdin()),
  snapshot: (dir, [runDir], now) => writeSnapshot(dir, resolve(runDir || ''), now),
};

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [dir, command, ...args] = process.argv.slice(2);
  if (!dir || !Object.hasOwn(COMMANDS, command ?? '')) {
    console.error('usage: node scripts/user-profile.js <data_dir> <status | items [status] | confirm <id…> | reject <id…> | snapshot <run_dir>>, or with JSON on stdin: <import | update <id> | set | contacts>');
    process.exit(1);
  }
  try { console.log(JSON.stringify(COMMANDS[command](resolve(dir), args, new Date()), null, 2)); }
  catch (e) { console.error(`${e.name}: ${e.message}`); process.exit(2); }
}
