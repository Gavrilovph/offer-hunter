// Fact registry: what is known about the user's experience, where it came from and what the user confirmed.
// Pure functions over the registry object; files are handled by user-profile.js.
import { normCompany } from './dedup.js';
import { sha256 } from './storage.js';
import { assertValid } from './validate.js';

const INTERVIEW_SOURCE = 'interview';
const META = new Set(['id', 'source_ids', 'confirmed', 'rejected_at']);

const lower = s => s.trim().toLowerCase();
const spellings = skill => [skill.name, ...skill.aliases].map(lower);
const sameText = (a, b) => ['ru', 'en'].some(l => a[l] && b[l] && lower(a[l]) === lower(b[l]));

// same: the draft item describes an item already in the registry. compare: fields whose disagreement the user must resolve.
const KINDS = {
  roles: { prefix: 'role', same: (a, b) => normCompany(a.employer) === normCompany(b.employer) && a.start === b.start, compare: ['title', 'location', 'end', 'relevant'] },
  skills: { prefix: 'sk', same: (a, b) => spellings(a).some(s => spellings(b).includes(s)), compare: ['level'] },
  facts: { prefix: 'f', same: (a, b) => a.role_id === b.role_id && sameText(a.text, b.text), compare: ['text'] },
  education: { prefix: 'edu', same: (a, b) => sameText(a.institution, b.institution) && sameText(a.degree, b.degree), compare: ['year'] },
  certificates: { prefix: 'cert', same: (a, b) => lower(a.issuer) === lower(b.issuer) && lower(a.title) === lower(b.title), compare: ['date'] },
  languages: { prefix: 'lang', same: (a, b) => a.code === b.code, compare: ['level'] },
  never_claim: { prefix: 'no', same: (a, b) => lower(a.text) === lower(b.text), compare: [], final: true },
};
export const CONFIRMABLE = Object.freeze(Object.keys(KINDS).filter(k => !KINDS[k].final));

export const emptyRegistry = () => ({
  schema_version: 1, sources: [], ...Object.fromEntries(Object.keys(KINDS).map(k => [k, []])), questions: [],
});

const canonical = v => (Array.isArray(v) ? `[${v.map(canonical)}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k]))}}` : JSON.stringify(v));
const contentHash = item => sha256(canonical(Object.fromEntries(Object.entries(item).filter(([k]) => !META.has(k)))));

// The confirmation covers the exact content, so an edited item needs the user's yes again, however it was edited.
export function statusOf(item) {
  if (item.rejected_at) return 'rejected';
  if (!item.confirmed) return 'proposed';
  return item.confirmed.hash === contentHash(item) ? 'confirmed' : 'changed';
}

const confirmed = list => list.filter(x => statusOf(x) === 'confirmed');

// Items that may appear in application materials. A fact also needs its role to be confirmed.
export function usable(registry, kind) {
  const items = confirmed(registry[kind]);
  if (kind !== 'facts') return items;
  const roles = new Set(confirmed(registry.roles).map(r => r.id));
  return items.filter(f => f.role_id === null || roles.has(f.role_id));
}

export const confirmedSkillNames = registry => [...new Set(usable(registry, 'skills').flatMap(s => [s.name, ...s.aliases]))];

// Distinct calendar months in confirmed relevant roles. Overlapping jobs are not counted twice.
export function experienceYears(registry, now) {
  const months = new Set();
  const index = ym => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5)) - 1;
  for (const role of usable(registry, 'roles').filter(r => r.relevant)) {
    const end = index(role.end ?? now.toISOString().slice(0, 7));
    for (let m = index(role.start); m <= end; m++) months.add(m);
  }
  return months.size ? Math.floor((months.size / 12) * 10) / 10 : null;
}

const allItems = registry => Object.keys(KINDS).flatMap(k => registry[k]);

export function openQuestions(registry) {
  const settled = new Set(allItems(registry).filter(x => ['confirmed', 'rejected'].includes(statusOf(x))).map(x => x.id));
  return registry.questions.filter(q => q.about.some(id => !settled.has(id)));
}

const nextId = (list, prefix) => `${prefix}-${1 + Math.max(0, ...list.map(x => Number(x.id.split('-').at(-1))))}`;

function checked(registry) {
  assertValid('facts', registry);
  const roles = new Set(registry.roles.map(r => r.id));
  const skills = new Set(registry.skills.map(s => s.name));
  for (const role of registry.roles) if (role.end && role.end < role.start) throw new Error(`${role.id}: ends before it starts`);
  for (const f of registry.facts) {
    if (f.role_id && !roles.has(f.role_id)) throw new Error(`${f.id}: unknown role "${f.role_id}"`);
    if (!f.text.ru && !f.text.en) throw new Error(`${f.id}: no text`);
    for (const s of f.skills) if (!skills.has(s)) throw new Error(`${f.id}: unknown skill "${s}"`);
  }
  return registry;
}
export const assertRegistry = checked;

const isText = v => v && typeof v === 'object';
const differs = (a, b) => (isText(a) && isText(b) ? ['ru', 'en'].some(l => a[l] && b[l] && a[l] !== b[l]) : a != null && b !== undefined && !isText(b) && a !== b);

// Adds items found in resume files (language versions of one resume come together) or said in the interview. Nothing becomes usable here. Known items gain a source;
// disagreements with them are returned for the user to resolve.
export function importDraft(current, draft, { now }) {
  const registry = structuredClone(current);
  const added = [], known = [], conflicts = [];
  const { sources = [], questions = [], ...items } = draft;
  for (const kind of Object.keys(items)) if (!KINDS[kind]) throw new Error(`unknown section "${kind}"`);

  const sourceIds = sources.map(source => {
    const seen = registry.sources.find(s => s.sha256 === source.sha256);
    if (seen) return seen.id;
    const id = nextId(registry.sources, 'src');
    registry.sources.push({ id, ...source, added_at: now.toISOString() });
    return id;
  });
  if (!sourceIds.length) sourceIds.push(INTERVIEW_SOURCE);

  const refs = new Map();
  const resolve = ref => { if (!refs.has(ref)) throw new Error(`unknown ${ref.replace(':', ' "')}"`); return refs.get(ref); };
  for (const kind of Object.keys(KINDS)) {
    const { prefix, same, compare, final } = KINDS[kind];
    for (const { ref, role_ref, ...content } of items[kind] || []) {
      if (Object.keys(content).some(k => META.has(k))) throw new Error(`${kind}: ids, sources and confirmations are set by the program`);
      if (kind === 'facts') content.role_id = role_ref == null ? null : resolve(`role:${role_ref}`);
      let item = registry[kind].find(x => same(x, content));
      if (item) {
        item.source_ids = [...new Set([...item.source_ids, ...sourceIds])];
        known.push(item.id);
        for (const field of compare) if (differs(item[field], content[field])) conflicts.push({ id: item.id, field, current: item[field], found: content[field] });
      } else {
        item = { id: nextId(registry[kind], prefix), source_ids: [...sourceIds], ...(final ? {} : { confirmed: null, rejected_at: null }), ...content };
        registry[kind].push(item);
        added.push(item.id);
      }
      const name = ref ?? content.name;
      if (name) refs.set(`${kind.replace(/s$/, '')}:${name}`, item.id);
    }
  }
  for (const { about, ask } of questions) {
    if (registry.questions.some(q => q.ask === ask)) continue;
    registry.questions.push({ id: nextId(registry.questions, 'q'), about: about.map(resolve), ask });
  }
  return { registry: checked(registry), added, known, conflicts };
}

function change(registry, ids, fn) {
  const next = structuredClone(registry);
  const items = CONFIRMABLE.flatMap(k => next[k]);
  const missing = ids.filter(id => !items.some(x => x.id === id));
  if (!ids.length || missing.length) throw new Error(missing.length ? `unknown ids: ${missing.join(', ')}` : 'no ids given');
  for (const id of ids) fn(items.find(x => x.id === id));
  return checked(next);
}

export const confirmItems = (registry, ids, now) => change(registry, ids, x => Object.assign(x, { confirmed: { at: now.toISOString(), hash: contentHash(x) }, rejected_at: null }));
export const rejectItems = (registry, ids, now) => change(registry, ids, x => Object.assign(x, { rejected_at: now.toISOString() }));

// Corrections come from the user, so the interview becomes one of the sources. The item must be confirmed again.
export const updateItem = (registry, id, patch) => change(registry, [id], x => {
  const fixed = Object.keys(patch).filter(k => META.has(k));
  if (fixed.length) throw new Error(`cannot update: ${fixed.join(', ')}`);
  Object.assign(x, patch);
  if (!x.source_ids.includes(INTERVIEW_SOURCE)) x.source_ids.push(INTERVIEW_SOURCE);
});
