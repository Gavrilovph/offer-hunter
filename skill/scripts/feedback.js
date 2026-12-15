// User feedback log: job-search-data/feedback.jsonl (append-only; undo is a new record).
// Feedback never edits the profile: company / role exclusions are only proposed to the user.
import { join } from 'node:path';
import { readJsonl, appendJsonl } from './storage.js';
import { assertValid } from './validate.js';

export const FEEDBACK_FILE = 'feedback.jsonl';

const NEEDS = {
  dismiss: ['opportunity_id'], applied: ['opportunity_id'], exclude_company: ['company'],
  positive: ['opportunity_id'], negative: ['opportunity_id'],
  same: ['opportunity_id', 'other_id'], different: ['opportunity_id', 'other_id'], undo: ['ref'],
};
export const FEEDBACK_TYPES = Object.freeze(Object.keys(NEEDS));
const FIELDS = ['opportunity_id', 'other_id', 'company', 'title', 'url', 'note', 'ref'];

export class FeedbackError extends Error {
  constructor(message) { super(message); this.name = 'FeedbackError'; }
}

export function loadFeedback(dataDir) {
  const { records, errors } = readJsonl(join(dataDir, FEEDBACK_FILE));
  if (errors.length) throw new FeedbackError(`${FEEDBACK_FILE}: unreadable lines ${errors.map(e => e.line).join(', ')}`);
  return records.map(r => assertValid('feedback', r));
}

export function activeFeedback(records) {
  const undone = new Set(records.filter(r => r.type === 'undo').map(r => r.ref));
  return records.filter(r => r.type !== 'undo' && !undone.has(r.id));
}

export function addFeedback(dataDir, input, now = new Date()) {
  const records = loadFeedback(dataDir);
  if (!Object.hasOwn(NEEDS, input.type)) throw new FeedbackError(`unknown feedback type "${input.type}" (expected ${FEEDBACK_TYPES.join(' | ')})`);
  const missing = NEEDS[input.type].filter(f => !input[f]);
  if (missing.length) throw new FeedbackError(`feedback "${input.type}" needs ${missing.join(', ')}`);
  if (input.type === 'undo' && !activeFeedback(records).some(r => r.id === input.ref)) throw new FeedbackError(`no active feedback "${input.ref}" to undo`);
  if (['same', 'different'].includes(input.type) && input.opportunity_id === input.other_id) throw new FeedbackError('feedback needs two distinct ids');
  const record = { schema_version: 1, id: `fb-${records.length + 1}`, at: now.toISOString(), type: input.type };
  for (const f of FIELDS) if (input[f]) record[f] = input[f];
  appendJsonl(join(dataDir, FEEDBACK_FILE), [assertValid('feedback', record)]);
  return record;
}

// The user's own list of applications from hh.ru. Importing it again adds only what has changed.
const HH_STATUS = { RESPONSE: 'ждёт ответа', INVITATION: 'приглашение', DISCARD: 'отказ' };
const APPLICATION_DAYS = 365;

export function importApplications(dataDir, items, now = new Date()) {
  if (!Array.isArray(items)) throw new FeedbackError('expected a JSON array of applications');
  items.forEach((a, i) => {
    if (!/^\d+$/.test(a?.vacancy_id) || !a.status || Number.isNaN(Date.parse(a.applied_at))) throw new FeedbackError(`application ${i + 1} needs vacancy_id, status and applied_at`);
  });
  const out = { added: 0, updated: 0, unchanged: 0, too_old: 0 };
  for (const a of items) {
    if (now - Date.parse(a.applied_at) > APPLICATION_DAYS * 864e5) { out.too_old++; continue; }
    const opportunity_id = `src:hh:${a.vacancy_id}`;
    const note = `hh.ru: ${HH_STATUS[a.status] || a.status}, отклик ${a.applied_at.slice(0, 10)}`;
    const known = activeFeedback(loadFeedback(dataDir)).filter(r => r.type === 'applied' && r.opportunity_id === opportunity_id);
    if (known.some(r => r.note === note)) { out.unchanged++; continue; }
    addFeedback(dataDir, { type: 'applied', opportunity_id, company: a.company, title: a.title, url: `https://hh.ru/vacancy/${a.vacancy_id}`, note }, now);
    for (const r of known) addFeedback(dataDir, { type: 'undo', ref: r.id }, now);
    out[known.length ? 'updated' : 'added']++;
  }
  return out;
}

const pairKey = (a, b) => [a, b].sort().join('|');

// What the pipeline takes from active feedback.
export function feedbackEffects(records) {
  const active = activeFeedback(records);
  const of = type => active.filter(r => r.type === type);
  const pairs = new Map();
  for (const r of active.filter(r => r.type === 'same' || r.type === 'different')) pairs.set(pairKey(r.opportunity_id, r.other_id), r);
  const example = r => ({ id: r.id, opportunity_id: r.opportunity_id, title: r.title || null, company: r.company || null });
  return {
    history: [...of('dismiss'), ...of('applied')].map(r => ({
      identity_keys: [r.opportunity_id], url: r.url || null, company: r.company || null, title: r.title || null,
      state: r.type === 'dismiss' ? 'dismissed' : 'applied', at: r.at,
    })),
    links: {
      same: [...pairs.values()].filter(r => r.type === 'same').map(r => [r.opportunity_id, r.other_id]),
      different: [...pairs.values()].filter(r => r.type === 'different').map(r => [r.opportunity_id, r.other_id]),
    },
    examples: { positive: of('positive').map(example), negative: of('negative').map(example) },
    proposals: of('exclude_company').map(r => ({ id: r.id, company: r.company, note: r.note || null })),
  };
}
