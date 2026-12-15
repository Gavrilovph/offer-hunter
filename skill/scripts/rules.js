#!/usr/bin/env node
// Proposals to change the search settings: preview, the user's decision, history and undo. Offline.
// node scripts/rules.js <data_dir> review            the user's decisions and replies that a proposal can be based on
// node scripts/rules.js <data_dir> propose           { setting, add | remove | to, basis, refs, why } on stdin; saves a proposal and shows its effect
// node scripts/rules.js <data_dir> preview rule-N    the effect of a pending proposal on the vacancies already found
// node scripts/rules.js <data_dir> accept rule-N | decline rule-N | undo rule-N | log
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApplications } from './applications.js';
import { setting as effective } from './config.js';
import { normCompany } from './dedup.js';
import { activeFeedback, feedbackEffects, loadFeedback } from './feedback.js';
import { compare, effectOf, findJudged, judge, savedVacancies, verdict } from './preview.js';
import { appendRule, loadRules, moveValue, RuleError, same } from './rules-log.js';
import { changeSearch, loadSearch, searchProfile } from './user-profile.js';

// A single case is not a pattern. The user's own request needs no statistics.
export const NEEDED = Object.freeze({ feedback: 5, replies: 10 });
const DIRECTION = { dismiss: 'against', negative: 'against', exclude_company: 'against', positive: 'for' };
const FINISHED = ['rejected', 'offer'];

// Proposals and changes with their current state, computed from the log.
function fold(events) {
  const undone = new Set(events.filter(e => e.by === 'undo').map(e => e.ref));
  const changes = events.filter(e => e.type === 'change').map(e => ({ ...e, undone: undone.has(e.id) }));
  const proposals = events.filter(e => e.type === 'proposal').map(p => {
    const change = changes.find(c => c.by === 'proposal' && c.ref === p.id);
    const refusal = events.find(e => e.type === 'declined' && e.ref === p.id);
    return { ...p, status: refusal ? 'declined' : !change ? 'pending' : change.undone ? 'undone' : 'accepted', decided_at: (refusal ?? change)?.at ?? null, change: change?.id ?? null };
  });
  return { proposals, changes };
}
const state = dataDir => fold(loadRules(dataDir));

function pending(dataDir, id) {
  const p = state(dataDir).proposals.find(x => x.id === id);
  if (!p) throw new RuleError(`no proposal "${id}"`);
  if (p.status !== 'pending') throw new RuleError(`proposal ${id} is already ${p.status}`);
  return p;
}

// The patch that brings the changes into the current settings.
const patchOf = (dataDir, changes) => { const search = loadSearch(dataDir); return Object.fromEntries(changes.map(c => [c.setting, moveValue(c, search[c.setting])])); };
const basedOn = (dataDir, refs) => loadFeedback(dataDir).filter(f => refs.includes(f.id) && f.opportunity_id).map(f => f.opportunity_id);

function effect(dataDir, { changes, refs = [] }, now) {
  const patch = patchOf(dataDir, changes);
  const result = compare(savedVacancies(dataDir, now), searchProfile(dataDir, now), searchProfile(dataDir, now, patch), basedOn(dataDir, refs));
  return { effect: effectOf(Object.keys(patch)), ...result };
}

function target(search, { setting, to, add, remove }) {
  if (to !== undefined && (add || remove)) throw new RuleError('give either "to" or "add" and "remove"');
  const current = search[setting];
  if (to !== undefined) return to;
  if (!add?.length && !remove?.length) throw new RuleError('a proposal needs "to", "add" or "remove"');
  if (current != null && !Array.isArray(current)) throw new RuleError(`"${setting}" is not a list, use "to"`);
  const absent = (remove || []).filter(x => !current?.includes(x));
  if (absent.length) throw new RuleError(`"${setting}" does not contain ${absent.join(', ')}`);
  return [...(current || []).filter(x => !remove?.includes(x)), ...(add || []).filter(x => !current?.includes(x))];
}

function checkBasis(dataDir, { basis, refs }, proposals) {
  if (basis === 'user') return;
  const used = new Set(proposals.filter(p => p.status === 'accepted').flatMap(p => p.refs || []));
  const known = basis === 'feedback' ? activeFeedback(loadFeedback(dataDir)).filter(f => DIRECTION[f.type]) : loadApplications(dataDir).filter(a => FINISHED.includes(a.status));
  const wrong = refs.filter(id => used.has(id) || !known.some(x => x.id === id));
  if (wrong.length) throw new RuleError(`cannot be used as a basis: ${wrong.join(', ')}`);
  if (refs.length < NEEDED[basis]) throw new RuleError(`not enough ${basis}: ${refs.length} of ${NEEDED[basis]}`);
  if (basis === 'feedback' && new Set(known.filter(f => refs.includes(f.id)).map(f => DIRECTION[f.type])).size > 1) throw new RuleError('the decisions point in different directions');
}

export function propose(dataDir, input, now = new Date()) {
  const { setting, basis, why } = input, refs = [...new Set(input.refs || [])];
  if (!['user', ...Object.keys(NEEDED)].includes(basis)) throw new RuleError(`unknown basis "${basis}"`);
  if (!why?.trim()) throw new RuleError('a proposal needs "why"');
  const { proposals } = state(dataDir), search = loadSearch(dataDir);
  checkBasis(dataDir, { basis, refs }, proposals);
  const wanted = target(search, input);
  const to = searchProfile(dataDir, now, { [setting]: wanted })[setting];
  if (same(to, effective(search, setting))) throw new RuleError(`"${setting}" already has this value`);
  const twin = proposals.filter(p => ['pending', 'declined'].includes(p.status) && p.changes[0].setting === setting && same(p.changes[0].to, to)).at(-1);
  if (twin?.status === 'pending') throw new RuleError(`already proposed as ${twin.id}`);
  if (twin && basis !== 'user' && refs.filter(id => !twin.refs?.includes(id)).length < NEEDED[basis]) throw new RuleError(`the user declined this as ${twin.id}; it needs ${NEEDED[basis]} new cases`);
  const changes = [{ setting, from: search[setting], to }];
  const result = effect(dataDir, { changes, refs }, now);
  const proposal = appendRule(dataDir, { type: 'proposal', changes, basis, why: why.trim(), refs }, now);
  return { proposal: proposal.id, setting, current: effective(search, setting) ?? null, proposed: to, why: proposal.why, ...result };
}

export function preview(dataDir, id, now = new Date()) {
  const p = pending(dataDir, id);
  return { proposal: id, changes: p.changes, why: p.why, ...effect(dataDir, p, now) };
}

export function accept(dataDir, id, now = new Date()) {
  const p = pending(dataDir, id);
  return changeSearch(dataDir, patchOf(dataDir, p.changes), { by: 'proposal', ref: id }, now);
}

export function decline(dataDir, id, now = new Date()) {
  pending(dataDir, id);
  return { declined: id, at: appendRule(dataDir, { type: 'declined', ref: id }, now).at };
}

// Takes the ID of a change or of the accepted proposal behind it.
export function undo(dataDir, id, now = new Date()) {
  const { changes, proposals } = state(dataDir);
  const change = changes.find(c => c.id === (proposals.find(p => p.id === id)?.change ?? id));
  if (!change) throw new RuleError(`no change "${id}" to undo`);
  if (change.undone) throw new RuleError(`${id} is already undone`);
  const patch = patchOf(dataDir, change.changes.map(({ setting, from, to }) => ({ setting, from: to, to: from })));
  return changeSearch(dataDir, patch, { by: 'undo', ref: change.id }, now);
}

export function log(dataDir) {
  const { proposals, changes } = state(dataDir);
  return {
    pending: proposals.filter(p => p.status === 'pending'),
    changes: changes.map(({ id, at, by, ref, changes, undone }) => ({ id, at, by, ...(ref ? { ref } : {}), changes, undone })).reverse(),
    declined: proposals.filter(p => p.status === 'declined'),
  };
}

// Everything a proposal may cite, with the verdict of the current settings next to the user's one.
export function review(dataDir, now = new Date()) {
  const { proposals } = state(dataDir), search = loadSearch(dataDir), records = loadFeedback(dataDir);
  const usedIn = id => proposals.find(p => p.status === 'accepted' && p.refs?.includes(id))?.id;
  const judged = judge(savedVacancies(dataDir, now), searchProfile(dataDir, now));
  const decisions = activeFeedback(records).filter(f => DIRECTION[f.type]).map(f => {
    const r = f.opportunity_id && findJudged(judged, f.opportunity_id);
    return { id: f.id, type: f.type, direction: DIRECTION[f.type], title: f.title ?? null, company: f.company ?? null, note: f.note ?? null, ...(usedIn(f.id) ? { used_in: usedIn(f.id) } : {}),
      now: r ? { ...verdict(r), factors: r.ranking && Object.fromEntries(r.ranking.factors.map(x => [x.factor, x.score])) } : null };
  });
  const apps = loadApplications(dataDir).filter(a => a.applied);
  const hidden = new Set((search.employer_exclusions || []).map(normCompany));
  return {
    needed: NEEDED, decisions, unused: decisions.filter(d => !d.used_in).length,
    replies: { finished: apps.filter(a => FINISHED.includes(a.status)).length, applications: apps.map(({ id, title, company, status, applied_on }) => ({ id, title, company, status, applied_on })) },
    companies_to_exclude: feedbackEffects(records).proposals.filter(p => !hidden.has(normCompany(p.company))),
    pending: proposals.filter(p => p.status === 'pending').map(({ id, changes, why }) => ({ id, changes, why })),
    declined: proposals.filter(p => p.status === 'declined').map(({ id, changes, why, decided_at }) => ({ id, changes, why, decided_at })),
  };
}

const COMMANDS = {
  review: { run: dir => review(dir) }, log: { run: dir => log(dir) }, propose: { run: dir => propose(dir, JSON.parse(readFileSync(0, 'utf8'))) },
  preview: { id: true, run: preview }, accept: { id: true, run: accept }, decline: { id: true, run: decline }, undo: { id: true, run: undo },
};

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [dir, command, ...args] = process.argv.slice(2);
  const known = Object.hasOwn(COMMANDS, command ?? '') && COMMANDS[command];
  if (!dir || !known || args.length !== (known.id ? 1 : 0)) {
    console.error('usage: node scripts/rules.js <data_dir> <review | log | propose (JSON on stdin) | preview rule-N | accept rule-N | decline rule-N | undo rule-N>');
    process.exit(1);
  }
  try { console.log(JSON.stringify(known.run(resolve(dir), ...args), null, 2)); }
  catch (e) { console.error(`${e.name}: ${e.message}`); process.exit(2); }
}
