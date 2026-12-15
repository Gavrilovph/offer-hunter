#!/usr/bin/env node
// Applications and their statuses: <data_dir>/applications.jsonl. Append-only: an undo is a new line. Offline, nothing is sent.
// node scripts/applications.js <data_dir> list
// node scripts/applications.js <data_dir> status <status> (--application=app-N | --vacancy=<id> | --company= --title= [--url=]) [--date=YYYY-MM-DD] [--via=] [--note=]
// node scripts/applications.js <data_dir> undo app-N
// node scripts/applications.js <data_dir> import              the user's own hh.ru list as JSON on stdin
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setting } from './config.js';
import { identityKeys, normalizeHistoryEntry, normCompany, normText, normUrl, trigramSim } from './dedup.js';
import { localDate, lockPath } from './state.js';
import { appendJsonl, readJson, readJsonl, sha256, STORE, withRunGuard } from './storage.js';
import { termRegex } from './text.js';
import { loadSearch } from './user-profile.js';
import { assertValid } from './validate.js';

const REPEATABLE = ['responded', 'interview'];
// Sites where the user applies with the resume saved there: only the letter and the answers are sent.
const SITE_RESUME = ['hh', 'habr'];
const NOT_SENT = ['posting.md', 'review.md', 'resume.html'];
const SIMILAR_TITLE = 0.85;

export class ApplicationError extends Error {
  constructor(message) { super(message); this.name = 'ApplicationError'; }
}

const fileOf = dataDir => join(dataDir, STORE.applications);
export const foldersDir = dataDir => join(dataDir, 'applications');

// The file also holds draft lines of old runs, which are not applications.
function loadEvents(dataDir) {
  const { records, errors } = readJsonl(fileOf(dataDir));
  if (errors.length) throw new ApplicationError(`${STORE.applications}: unreadable lines ${errors.map(e => e.line).join(', ')}`);
  return records.filter(r => r.type !== 'draft').map(r => assertValid('application-event', r));
}

// The current state of every application, computed from its lines.
function fold(events) {
  const undone = new Set(events.filter(e => e.type === 'undo').map(e => e.ref)), apps = new Map();
  for (const e of events) {
    if (e.type !== 'status' || undone.has(e.id)) continue;
    const app = apps.get(e.application_id) || { id: e.application_id, ...e.vacancy, status: null, applied: false, applied_on: null, folder: null, sent: null, events: [] };
    app.status = e.status;
    if (!['prepared', 'withdrawn'].includes(e.status)) app.applied = true;
    if (e.status === 'applied') app.applied_on = e.date;
    if (e.folder) app.folder = e.folder;
    if (e.sent) app.sent = e.sent;
    app.events.push(e);
    apps.set(app.id, app);
  }
  return [...apps.values()];
}
export const loadApplications = dataDir => fold(loadEvents(dataDir));
export const findApplication = (apps, keys) => apps.find(a => a.keys.some(k => keys.includes(k))) ?? null;

// The newest saved version of a vacancy and every key it is known by. `id` is a vacancy ID or an opportunity ID.
export function savedVacancy(dataDir, id) {
  const { records } = readJsonl(join(dataDir, STORE.vacancies));
  const decisions = records.filter(r => r.type === 'decision' && (r.opportunity_id === id || r.member_ids?.includes(id))).reverse();
  const ids = new Set([id, decisions[0]?.member_ids?.[0]]);
  const vacancy = records.filter(r => r.type === 'observation' && ids.has(r.vacancy.id)).at(-1)?.vacancy;
  if (!vacancy) throw new ApplicationError(`no saved vacancy "${id}"`);
  return { vacancy, decisions, keys: [...new Set([...identityKeys(vacancy), ...decisions.flatMap(d => d.identity_keys || [d.opportunity_id])])] };
}

const roleText = title => normText(title).replace(/front end/g, 'frontend');
function similarRole(a, b, profile) {
  if (!a || !b) return true;
  const [x, y] = [roleText(a), roleText(b)];
  const wanted = [profile.job_title, ...(profile.role_aliases || []), ...(profile.keywords || [])].filter(Boolean).map(roleText);
  return x === y || trigramSim(x, y) >= SIMILAR_TITLE || [x, y].every(t => wanted.some(w => termRegex(w).test(t)));
}

// Other applications to the same company. A similar role needs the user's decision, another one is only mentioned.
export function companyApplications(apps, { companies, title, keys }, profile) {
  const names = new Set(companies.map(normCompany).filter(Boolean));
  return apps.filter(a => a.applied && names.has(normCompany(a.company)) && !a.keys.some(k => keys.includes(k)))
    .map(a => ({ id: a.id, title: a.title, status: a.status, date: a.applied_on, similar: similarRole(a.title, title, profile) }));
}

// What a search takes from here: the same vacancy is never offered again.
export const applicationHistory = apps => apps.filter(a => a.status !== 'prepared').map(a => ({
  identity_keys: a.keys, url: a.url, company: a.company, title: a.title, state: a.applied ? 'applied' : 'dismissed', at: a.events[0].at,
}));

// Files the user changed after the last build.
export function editedFiles(dir) {
  const manifest = join(dir, 'manifest.json');
  if (!existsSync(manifest)) return [];
  return Object.entries(readJson(manifest).files).filter(([f, hash]) => existsSync(join(dir, f)) && sha256(readFileSync(join(dir, f))) !== hash).map(([f]) => f);
}

export function folderOf(dataDir, vacancyId) {
  const root = foldersDir(dataDir);
  return (existsSync(root) ? readdirSync(root) : []).find(d => existsSync(join(root, d, 'manifest.json')) && readJson(join(root, d, 'manifest.json')).vacancy_id === vacancyId) ?? null;
}

// A copy of what was sent, as it is now, including the user's own edits.
function keepSent(dataDir, folder, via) {
  const dir = join(foldersDir(dataDir), folder), target = join(dir, 'sent');
  const files = Object.keys(readJson(join(dir, 'manifest.json')).files)
    .filter(f => !NOT_SENT.includes(f) && !(SITE_RESUME.includes(via) && f.endsWith('.pdf')) && existsSync(join(dir, f)));
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { mode: 0o700 });
  for (const f of files) copyFileSync(join(dir, f), join(target, f));
  const edited = editedFiles(dir).filter(f => files.includes(f));
  return { sent: Object.fromEntries(files.map(f => [f, sha256(readFileSync(join(target, f)))])), ...(edited.length ? { edited } : {}) };
}

const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

// Adds one status line. `vacancy` describes an application that is not recorded yet.
function append(dataDir, events, { app, vacancy, status, source, date, via, note, folder }, now) {
  const next = (prefix, list) => `${prefix}-${1 + Math.max(0, ...list.map(x => Number(x.slice(prefix.length + 1))))}`;
  const kept = app?.folder && !app.sent && !['prepared', 'withdrawn'].includes(status) ? keepSent(dataDir, app.folder, via) : {};
  const event = assertValid('application-event', {
    schema_version: 1, type: 'status', id: next('ev', events.map(e => e.id)), at: now.toISOString(), application_id: app?.id ?? next('app', events.map(e => e.application_id)),
    status, source, date, ...(via ? { via } : {}), ...(note ? { note } : {}), ...(app ? {} : { vacancy }), ...(folder ? { folder } : {}), ...kept,
  });
  appendJsonl(fileOf(dataDir), [event]);
  events.push(event);
  return fold(events).find(a => a.id === event.application_id);
}

const guarded = (dataDir, fn) => withRunGuard(lockPath(dataDir), fn);
const today = (dataDir, now) => localDate(now, setting(loadSearch(dataDir), 'timezone'));

export function setStatus(dataDir, { status, application_id, vacancy_id, company, title, url, date, via, note }, now = new Date()) {
  if (status === 'prepared') throw new ApplicationError('"prepared" is recorded by the preparation of materials');
  if (date && (!isDate(date) || date > today(dataDir, now))) throw new ApplicationError(`wrong date "${date}", expected a past YYYY-MM-DD`);
  return guarded(dataDir, () => {
    const events = loadEvents(dataDir), apps = fold(events);
    let app, vacancy;
    if (application_id) {
      app = apps.find(a => a.id === application_id);
      if (!app) throw new ApplicationError(`no application "${application_id}"`);
    } else {
      if (vacancy_id) {
        const saved = savedVacancy(dataDir, vacancy_id);
        vacancy = { keys: saved.keys, company: saved.vacancy.company ?? null, title: saved.vacancy.title ?? null, url: saved.vacancy.url ?? null };
      } else {
        if (!company || !title) throw new ApplicationError('name the application, the vacancy, or the company with the title');
        vacancy = { keys: url ? [...new Set([...normalizeHistoryEntry({ url }).keys, 'url:' + normUrl(url)])] : [], company, title, url: url ?? null };
      }
      app = findApplication(apps, vacancy.keys) ?? (vacancy_id || url ? null
        : apps.find(a => normCompany(a.company) === normCompany(company) && normText(a.title) === normText(title)) ?? null);
    }
    if (status === 'applied' && app && app.status !== 'prepared') throw new ApplicationError(`already recorded: ${describe(app)}`);
    if (app?.status === status && !REPEATABLE.includes(status)) throw new ApplicationError(`already recorded: ${describe(app)}`);
    if (status === 'withdrawn' && !app) throw new ApplicationError('there is no application to withdraw');
    const saved = append(dataDir, events, { app, vacancy, status, source: 'user', date: date ?? today(dataDir, now), via, note }, now);
    return { ...view(saved, dataDir, now), same_company: companyApplications(apps, { companies: [saved.company], title: saved.title, keys: saved.keys }, loadSearch(dataDir)) };
  });
}

// Called after a successful build. A rebuild adds nothing.
export function recordPrepared(dataDir, { keys, vacancy, folder }, now) {
  return guarded(dataDir, () => {
    const events = loadEvents(dataDir), app = findApplication(fold(events), keys);
    if (app?.folder === folder) return app.id;
    return append(dataDir, events, { app, status: 'prepared', source: 'program', date: today(dataDir, now), folder,
      vacancy: { keys, company: vacancy.company ?? null, title: vacancy.title ?? null, url: vacancy.url ?? null } }, now).id;
  });
}

// Cancels the latest status of an application.
export function undoStatus(dataDir, applicationId, now = new Date()) {
  return guarded(dataDir, () => {
    const events = loadEvents(dataDir), app = fold(events).find(a => a.id === applicationId);
    if (!app) throw new ApplicationError(`no application "${applicationId}"`);
    const last = app.events.at(-1), id = `ev-${1 + Math.max(...events.map(e => Number(e.id.slice(3))))}`;
    appendJsonl(fileOf(dataDir), [assertValid('application-event', { schema_version: 1, type: 'undo', id, at: now.toISOString(), application_id: applicationId, ref: last.id })]);
    const left = loadApplications(dataDir).find(a => a.id === applicationId);
    return { cancelled: last.status, application: left ? view(left, dataDir, now) : null };
  });
}

// The user's own list of applications from hh.ru. Importing it again adds only what has changed.
const HH_STATUS = { RESPONSE: 'applied', INVITATION: 'responded', DISCARD: 'rejected' };
const IMPORT_DAYS = 365;

export function importApplications(dataDir, items, now = new Date()) {
  if (!Array.isArray(items)) throw new ApplicationError('expected a JSON array of applications');
  items.forEach((a, i) => {
    if (!/^\d+$/.test(a?.vacancy_id) || !a.status || Number.isNaN(Date.parse(a.applied_at))) throw new ApplicationError(`application ${i + 1} needs vacancy_id, status and applied_at`);
  });
  return guarded(dataDir, () => {
    const events = loadEvents(dataDir), out = { added: 0, updated: 0, unchanged: 0, too_old: 0, unknown_statuses: [] };
    for (const a of items) {
      if (now - Date.parse(a.applied_at) > IMPORT_DAYS * 864e5) { out.too_old++; continue; }
      if (!Object.hasOwn(HH_STATUS, a.status) && !out.unknown_statuses.includes(a.status)) out.unknown_statuses.push(a.status);
      const keys = [`src:hh:${a.vacancy_id}`], known = findApplication(fold(events), keys);
      let app = known;
      const add = (status, date) => { app = append(dataDir, events, { app, status, source: 'hh', date, via: status === 'applied' ? 'hh' : undefined,
        vacancy: { keys, company: a.company ?? null, title: a.title ?? null, url: `https://hh.ru/vacancy/${a.vacancy_id}` } }, now); };
      const before = events.length;
      if (!app?.applied) add('applied', a.applied_at.slice(0, 10));
      // The list does not say when the employer answered. What the user recorded later is not replaced.
      const answer = HH_STATUS[a.status];
      if (answer === 'rejected' && !app.events.some(e => e.status === 'rejected')) add('rejected', null);
      if (answer === 'responded' && app.status === 'applied') add('responded', null);
      out[events.length === before ? 'unchanged' : known ? 'updated' : 'added']++;
    }
    return out;
  });
}

export const STATUS_RU = { prepared: 'материалы готовы, не отправлено', applied: 'ждёт ответа', responded: 'работодатель ответил', interview: 'собеседование', offer: 'оффер', rejected: 'отказ', withdrawn: 'отозван' };
export const describe = app => [app.company, app.title, STATUS_RU[app.status], app.applied_on].filter(Boolean).join(', ');

const view = ({ keys, applied, events, ...app }, dataDir, now) => ({
  ...app, ...(app.folder ? { folder: join(foldersDir(dataDir), app.folder) } : {}),
  ...(app.status === 'applied' && app.applied_on ? { waiting_days: Math.round((Date.parse(today(dataDir, now)) - Date.parse(app.applied_on)) / 864e5) } : {}),
  events: events.map(({ status, date, source, via, note, edited }) => ({ status, date, source, ...(via ? { via } : {}), ...(note ? { note } : {}), ...(edited ? { edited } : {}) })),
});
export const listApplications = (dataDir, now = new Date()) => loadApplications(dataDir).map(a => view(a, dataDir, now));

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2), [dir, command, value] = args.filter(a => !a.startsWith('--'));
  const arg = name => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) || undefined;
  const COMMANDS = {
    list: () => listApplications(resolve(dir)),
    status: () => setStatus(resolve(dir), { status: value, application_id: arg('application'), vacancy_id: arg('vacancy'), company: arg('company'), title: arg('title'), url: arg('url'), date: arg('date'), via: arg('via'), note: arg('note') }),
    undo: () => undoStatus(resolve(dir), value),
    import: () => importApplications(resolve(dir), JSON.parse(readFileSync(0, 'utf8'))),
  };
  if (!dir || !Object.hasOwn(COMMANDS, command ?? '') || (['status', 'undo'].includes(command) && !value)) {
    console.error('usage: node scripts/applications.js <data_dir> <list | status <status> (--application= | --vacancy= | --company= --title= [--url=]) [--date=] [--via=] [--note=] | undo <app-N> | import (JSON on stdin)>');
    process.exit(1);
  }
  try { console.log(JSON.stringify(COMMANDS[command](), null, 1)); }
  catch (e) { console.error(`${e.name}: ${e.message}`); process.exit(2); }
}
