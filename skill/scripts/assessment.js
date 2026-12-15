import { sha256 } from './storage.js';
import { assertValid } from './validate.js';
import { norm, termRegex, OPTIONAL_MARKERS, NEGATION_MARKERS } from './text.js';

// Generated timestamps and feedback history do not change the meaning of a job.
export function assessmentHash(o, profile) {
  const { history, last_run_date, last_full_discovery_date, ...settings } = profile;
  const snapshots = (o.snapshots || [o]).map(({ discovered_at, verified_at, link_cache_hit, raw, ...s }) => {
    if (s.origin) s.origin = { ...s.origin, verified_at: null };
    return s;
  });
  return sha256(JSON.stringify({ settings, snapshots }));
}

export function indexAssessments(data, opportunities) {
  const ids = new Set(opportunities.map(o => o.opportunity_id));
  const index = new Map();
  for (const a of assertValid('assessments', data).assessments) {
    if (!ids.has(a.opportunity_id) || index.has(a.opportunity_id)) throw new Error('unknown or duplicate assessment: ' + a.opportunity_id);
    index.set(a.opportunity_id, a);
  }
  return index;
}

const flat = s => norm(s).replace(/\s+/g, ' ').trim();
export function quoteVerified(d, e) {
  const q = flat(e.quote);
  if (!/[\p{L}\p{N}]/u.test(q) || ![d.title, d.description, d.snippet].some(text => flat(text).includes(q))) return false;
  return !['tech_blocker', 'skill'].includes(e.criterion) || (!!e.term?.trim() && termRegex(e.term).test(q));
}

function allowed(e, a, p) {
  if (e.profile_term && (e.criterion !== 'skill' || !p.skills?.includes(e.profile_term))) return false;
  switch (e.criterion) {
    case 'role': case 'requirements': return a[e.criterion] === e.classification;
    case 'semantic_rule': return p.semantic_rules?.includes(e.term) && ['violation', 'ambiguous'].includes(e.classification);
    case 'tech_blocker': return p.user_blockers_tech?.some(t => t.toLowerCase() === e.term?.toLowerCase())
      && ['required', 'optional', 'context', 'negated', 'ambiguous'].includes(e.classification);
    case 'skill': return ['required', 'optional'].includes(e.classification);
    case 'language': return /^[a-z]{2}$/.test(e.term || '') && ['primary', 'required'].includes(e.classification);
    default: return false;
  }
}

// Arbitrary rules cannot be proved by string matching. Defer a violation with
// no shared subject, conflicting evidence or an explicit qualification.
export function supportsViolation(e, rules) {
  const terms = (norm(e.term).match(/[\p{L}\p{N}]{3,}/gu) || []).filter(t => !/^(как|the)$/iu.test(t));
  return terms.length > 0 && terms.every(t => termRegex(t).test(norm(e.quote))) &&
    !OPTIONAL_MARKERS.test(e.quote) && !NEGATION_MARKERS.test(e.quote) && !termRegex('не').test(e.quote) &&
    !rules.some(r => r.term === e.term && r.classification === 'ambiguous');
}

// The agent can cite the profile spelling separately from an inflected phrase.
// Keep at least one shared word and never infer a match from a partial skill.
export function confirmedSkill(profile, { term, profile_term }) {
  const key = s => flat(s).toLowerCase();
  if (profile.skills?.some(s => key(s) === key(term))) return true;
  if (!profile_term || !profile.skills?.includes(profile_term)) return false;
  const words = key(profile_term).split(' ');
  const quoted = key(term).split(' ');
  return words.length === quoted.length && words.length > 1 &&
    words.some((w, i) => w.length >= 3 && w === quoted[i]) &&
    words.every((w, i) => w === quoted[i] || (/^\p{Script=Cyrillic}{4}/u.test(w) && w.slice(0, 4) === quoted[i].slice(0, 4)));
}

export function verifyAssessment(o, profile, docs, a) {
  const invalid = reason => ({ reason, evidence: [] });
  if (!a) return invalid('assessment-missing');
  if (a.opportunity_id !== (o.opportunity_id || o.id) || a.input_hash !== assessmentHash(o, profile)) return invalid('assessment-stale');
  for (const e of a.evidence) {
    const d = docs.find(x => x.id === e.snapshot_id);
    if (!d || !allowed(e, a, profile) || !quoteVerified(d, e)) return invalid('assessment-invalid');
  }
  const supported = criterion => a.evidence.some(e => e.criterion === criterion &&
    flat(e.quote).length >= 2 && docs.some(d => d.id === e.snapshot_id && flat(d.description).includes(flat(e.quote))));
  if (!a.summary.trim()) return invalid('assessment-invalid');
  if ((a.role !== 'unknown' && !supported('role')) ||
      (a.requirements === 'match' && !supported('requirements'))) return invalid('assessment-unsubstantiated');
  return { ...a, reason: null };
}
