import { norm, termRegex, sections, quote, closedMarker, OPTIONAL_MARKERS, NEGATION_MARKERS, REQUIRED_MARKERS } from './text.js';
import { assessFreshness } from './freshness.js';
import { checkSalary } from './salary.js';
import { normCompany } from './dedup.js';
import { sourceIdOf, hasContact } from './normalize.js';
import { verifyAssessment, supportsViolation, confirmedSkill } from './assessment.js';

// Every evaluation produces exactly one result per criterion, in this order.
export const MANDATORY_CRITERIA = Object.freeze(['experience', 'role', 'geo', 'work_format', 'salary', 'global_blockers', 'tech_blockers', 'freshness', 'history', 'work_permit', 'english', 'language', 'assessment', 'response_route']);

const res = (criterion, result, reason_code, extra = {}) => ({ criterion, result, reason_code, evidence: null, source_id: null, complete: true, ...extra });

// ---------- helpers ----------

// Aggregator cards may «describe» a vacancy with its card fields only («В вакансии указаны удалённая работа и Москва. Зарплата: …»).
const TEMPLATE_MIN_WORDS = 15;
const wordsOf = s => new Set(norm(s).toLowerCase().match(/\p{L}{3,}/gu) || []);
const isTemplateDescription = s => {
  const known = wordsOf(`${s.title || ''} ${s.company || ''} ${s.location || ''}`);
  return [...wordsOf(s.description)].filter(w => !known.has(w)).length < TEMPLATE_MIN_WORDS;
};

// With a profile, a mirror's template description counts as missing.
export const docsOf = (o, p) => {
  const aggregators = p ? aggregatorSources(p) : new Set();
  const descriptionOf = s => (s.description == null || (p && !s.description_from_origin && isMirror(s, aggregators) && isTemplateDescription(s)) ? null : norm(s.description));
  return (o.snapshots?.length ? o.snapshots : [o]).map(s => ({ id: s.snapshot_id || s.id, title: norm(s.title), description: descriptionOf(s), snippet: s.description_snippet == null ? null : norm(s.description_snippet), evidence: [] }));
};

function findTerm(docs, term, { titles = true, descriptions = true } = {}) {
  const hits = [];
  for (const d of docs) {
    for (const [field, text] of [['title', titles ? d.title : null], ['description', descriptions ? d.description : null]]) {
      if (!text) continue;
      for (const m of text.matchAll(termRegex(term))) hits.push({ doc: d, field, index: m.index, text, match: m[0] });
    }
  }
  return hits;
}

function sectionAt(hit) {
  return sections(hit.text).find(s => s.start <= hit.index && hit.index < s.start + s.text.length)
    || { kind: 'unstructured', start: 0, text: hit.text };
}

// Sentence around a match (never crossing its section) and the clause right before the term (for negation).
function context(hit) {
  const t = hit.text;
  const sec = sectionAt(hit);
  const secEnd = sec.start + sec.text.length;
  let start = hit.index;
  while (start > sec.start && !/[.!?;\n]/.test(t[start - 1])) start--;
  let end = hit.index + hit.match.length;
  while (end < secEnd && !/[.!?;\n]/.test(t[end])) end++;
  // Keep lists ("required: SQL, SAP") together unless a qualifier could
  // apply to a different part of the sentence.
  const whole = t.slice(start, end);
  const qualified = OPTIONAL_MARKERS.test(whole);
  const split = qualified ? /,|\s+(?:но|а|и|but|while|whereas|and)\s+/iu : /,/;
  const before = t.slice(start, hit.index).split(split).at(-1);
  const after = t.slice(hit.index + hit.match.length, end).split(split)[0];
  const sentence = qualified ? before + hit.match + after : whole;
  const clause = before.split(':').at(-1);
  return { sentence, clause };
}

const sectionKind = hit => sectionAt(hit).kind;

// «Не казино», "no gambling": the denial stands right before the term.
const DENIED = /(?<![\p{L}\p{N}])(не|not|no|non)[\s-]+$/iu;
const isNegated = hit => hit.field !== 'title' &&
  (NEGATION_MARKERS.test(context(hit).clause) || DENIED.test(hit.text.slice(Math.max(0, hit.index - 8), hit.index)));

// Classifies one occurrence of a tech term: required | optional | negated | context | ambiguous.
function classifyOccurrence(hit) {
  if (hit.field === 'title') return 'required';
  const { sentence } = context(hit);
  if (OPTIONAL_MARKERS.test(sentence)) return 'optional';
  if (isNegated(hit)) return 'negated';
  const kind = sectionKind(hit);
  if (kind === 'optional') return 'optional';
  if (kind === 'context') return 'context';
  if (kind === 'requirements') return 'required';
  return REQUIRED_MARKERS.test(sentence) ? 'required' : 'ambiguous';
}

// ---------- criteria ----------

const LEVEL_RANK = { intern: 0, junior: 1, mid: 2, senior: 3, lead: 4 };
const LEAD_TITLE = /(?<![\p{L}\p{N}])(lead|team\s*lead|tech\s*lead|тимлид\p{L}*|техлид\p{L}*|principal|head\s+of|staff(?=\s+(?:[\p{L}/]+\s+){0,4}(?:engineer|developer))|ведущ\p{L}*|главн\p{L}*|руководител\p{L}*)(?![\p{L}\p{N}])/iu;
const SENIOR_TITLE = /(?<![\p{L}\p{N}])(senior|sr\.?|сеньор|синьор|старш\p{L}*)(?![\p{L}\p{N}])/iu;
const MIDDLE_TITLE = /(?<![\p{L}\p{N}])(middle|mid|мидл\p{L}*|миддл\p{L}*)(?![\p{L}\p{N}])/iu;
const JUNIOR_TITLE = /(?<![\p{L}\p{N}])(junior|джун|джуниор|младш\p{L}*)(?![\p{L}\p{N}])/iu;
const TRAINEE_TITLE = /(?<![\p{L}\p{N}])(intern|trainee|apprentice)(?![\p{L}\p{N}])/iu;
// «Junior/Middle» covers a middle developer, so only the top of the range matters.
const TITLES_FROM = { mid: [MIDDLE_TITLE, SENIOR_TITLE, LEAD_TITLE], senior: [SENIOR_TITLE, LEAD_TITLE], lead: [LEAD_TITLE] };
const reachesLevel = (title, level) => TITLES_FROM[level].some(r => r.test(title));
// A range counts by its upper level («Middle/Senior» is senior), unless it is open to juniors as well.
const titleLevel = title => (JUNIOR_TITLE.test(title) ? 'junior' : LEAD_TITLE.test(title) ? 'lead' : SENIOR_TITLE.test(title) ? 'senior' : null);

function experience(o, p, docs) {
  if (o.requirements?.employment_type === 'probation') return res('experience', 'block', 'probation-hh', { source_id: o.id });
  if (p.experience_level && p.experience_level !== 'junior') {
    for (const d of docs) {
      if (/стажировк|стажер|стажером|ученик|ищем\s+стаж/iu.test(d.title)) return res('experience', 'block', 'intern', { evidence: d.title, source_id: d.id });
      if (TRAINEE_TITLE.test(d.title) || (JUNIOR_TITLE.test(d.title) && !reachesLevel(d.title, p.experience_level))) return res('experience', 'block', 'junior', { evidence: d.title, source_id: d.id });
    }
  }
  // Two or more grades above the profile (junior → senior, mid → lead) is out of reach.
  const profileRank = LEVEL_RANK[p.experience_level];
  if (profileRank != null) {
    for (const s of o.snapshots?.length ? o.snapshots : [o]) {
      const level = s.requirements?.seniority;
      if (LEVEL_RANK[level] - profileRank >= 2) return res('experience', 'block', 'seniority-above-profile', { evidence: `seniority: ${level}`, source_id: s.id });
    }
    for (const d of docs) {
      const level = d.title && titleLevel(d.title);
      if (level && LEVEL_RANK[level] - profileRank >= 2) return res('experience', 'block', 'seniority-above-profile', { evidence: d.title, source_id: d.id });
    }
  }
  if (p.experience_years != null) {
    const required = o.requirements?.experience_years_min;
    if (required != null && required > p.experience_years) return res('experience', 'review', 'experience-above-profile', { evidence: `required ${required}+ years, profile ${p.experience_years}`, source_id: o.id });
  }
  return res('experience', p.experience_level || p.experience_years != null ? 'pass' : 'skip', p.experience_level || p.experience_years != null ? 'experience-ok' : 'experience-not-configured');
}

function role(o, p, docs, a) {
  for (const r of p.role_exclusions || []) {
    for (const d of docs) if (termRegex(r).test(d.title)) return res('role', 'block', 'role-excluded:' + r, { evidence: d.title, source_id: d.id });
  }
  if (a.reason) return res('role', 'skip', 'role-unassessed');
  const e = a.evidence.find(e => e.criterion === 'role');
  const basis = { evidence: e?.quote || null, source_id: e?.snapshot_id || null };
  if (a.role === 'mismatch') return res('role', 'block', 'role-mismatch', basis);
  if (a.role === 'match') return res('role', 'pass', 'role-match', basis);
  return res('role', 'review', 'role-' + a.role, { ...basis, complete: a.role !== 'unknown' });
}

function assessment(a, profile) {
  if (a.reason) return res('assessment', 'review', a.reason, { complete: false });
  const rules = a.evidence.filter(e => e.criterion === 'semantic_rule');
  const violation = rules.find(e => e.classification === 'violation' && supportsViolation(e, rules));
  if (violation) return res('assessment', 'block', 'semantic-rule:' + violation.term, { evidence: violation.quote, source_id: violation.snapshot_id });
  if (rules.length) return res('assessment', 'review', 'semantic-uncertain:' + rules[0].term, { evidence: rules[0].quote });
  const gap = a.evidence.find(e => e.criterion === 'skill' && e.classification === 'required' && !confirmedSkill(profile, e));
  if (gap) return res('assessment', 'review', 'skill-unconfirmed:' + gap.term, { evidence: gap.quote, source_id: gap.snapshot_id });
  return res('assessment', a.requirements === 'match' ? 'pass' : 'review', 'requirements-' + a.requirements, { evidence: a.summary });
}

function responseRoute(o) {
  if (o.response_route === 'contact' && hasContact(o)) return res('response_route', 'pass', 'contact');
  if (o.response_route === 'page' && (o.url || o.post_url || o.tg_message_link || o.origin?.url)) return res('response_route', 'pass', 'page');
  return res('response_route', 'review', 'route-unknown', { complete: false });
}

const RU_ONLY = /удал[её]нн?(?:о|ая\s+работа)\s+(?:по|из|в)\s+(?:Росси|РФ)|на\s+территории\s+(?:РФ|России|Российской)|(?:с\s+территории|из\s+любой\s+точки)\s+(?:РФ|России)(?!\s*(?:,|\/|и|или)\s*(?:СНГ|ЕАЭС|друг|стран|мир|Арм|Бел|Каз|РБ))|работ\p{L}*\s+в\s+РФ|только\s+(?:в|из|по)\s+(?:РФ|России)|резидент\p{L}*\s+(?:РФ|России)|только\s+для\s+граждан\s+(?:РФ|России)|только\s+граждан\p{L}*\s+(?:РФ|России)|(?<![\p{L}])РФ\s*\/\s*РБ|удал[её]нка\s*[·•|,]\s*Росси/giu;
const NEGATED_BEFORE = /(?:не|not\s+only|не\s+только|кроме|except)\s*$/iu;

const COUNTRY_ALIASES = {
  RU: ['россия', 'россии', 'рф', 'russia', 'russian federation'],
  US: ['сша', 'united states', 'америка', { cs: 'USA' }, { cs: 'US' }, { cs: 'U.S.' }],
  BY: ['беларусь', 'белоруссия', 'рб', 'belarus'],
  KZ: ['казахстан', 'kazakhstan'],
  AM: ['армения', 'armenia'],
  GE: ['грузия', 'georgia'],
  UZ: ['узбекистан', 'uzbekistan'],
  RS: ['сербия', 'serbia'],
  DE: ['германия', 'germany'],
  GB: ['великобритания', 'united kingdom', { cs: 'UK' }],
  CY: ['кипр', 'cyprus'],
  TR: ['турция', 'turkey', 'türkiye'],
  AE: ['оаэ', 'uae', 'united arab emirates', 'дубай', 'dubai'],
};
const countryCode = token => {
  const t = String(token).trim();
  if (COUNTRY_ALIASES[t.toUpperCase()]) return t.toUpperCase();
  const lower = t.toLowerCase();
  return Object.keys(COUNTRY_ALIASES).find(c => COUNTRY_ALIASES[c].some(a => (typeof a === 'string' ? a === lower : a.cs === t))) || t.toUpperCase();
};
const aliasRegexes = code => (COUNTRY_ALIASES[code] || [code]).map(a => (typeof a === 'string'
  ? termRegex(a)
  : new RegExp(`(?<![\\p{L}\\p{N}])${a.cs.replace(/\./g, '\\.')}(?![\\p{L}\\p{N}])`, 'gu')));
const mentions = (text, code) => !!text && aliasRegexes(code).some(r => { r.lastIndex = 0; return r.test(text); });

function geo(o, p, docs) {
  const excl = p.geo_exclusions || [];
  const incl = Array.isArray(p.geo_inclusions) ? p.geo_inclusions : [];
  if (!excl.length && !incl.length) return res('geo', 'skip', 'geo-not-configured');
  const countries = (o.countries || []).map(countryCode);
  const officeLike = o.work_format === 'office' || o.work_format === 'hybrid';

  if (excl.some(g => /^ru-only$/i.test(g))) {
    for (const d of docs) {
      // The listing card often states the geo («удалённо по РФ») that the full page omits.
      const text = `${d.title}\n${d.snippet || ''}\n${d.description || ''}`;
      for (const m of text.matchAll(RU_ONLY)) {
        if (NEGATED_BEFORE.test(text.slice(Math.max(0, m.index - 20), m.index))) continue;
        return res('geo', 'block', 'RU-only', { evidence: quote(text, m.index, m[0].length), source_id: d.id });
      }
    }
  }
  for (const token of excl.filter(g => !/^ru-only$/i.test(g))) {
    const code = countryCode(token);
    if (countries.length && countries.every(c => c === code)) return res('geo', 'block', 'geo-excluded:' + token, { evidence: countries.join(', '), source_id: o.id });
    if (officeLike && (mentions(o.location, code) || docs.some(d => mentions(d.description, code)))) return res('geo', 'block', 'geo-excluded:' + token, { evidence: o.location || `${o.work_format} + ${token}`, source_id: o.id });
  }
  if (incl.length) {
    const codes = incl.map(countryCode);
    if (countries.length) {
      return countries.some(c => codes.includes(c))
        ? res('geo', 'pass', 'geo-included', { evidence: countries.join(', ') })
        : res('geo', 'block', 'geo-not-included', { evidence: countries.join(', '), source_id: o.id });
    }
    const worldwide = docs.find(d => /worldwide|anywhere|из\s+любой\s+(?:точки|страны)|любой\s+стран/iu.test(d.description || ''));
    if (worldwide) return res('geo', 'pass', 'geo-worldwide', { source_id: worldwide.id });
    return res('geo', 'review', 'eligible_countries_unknown', { complete: false, evidence: o.location || null });
  }
  return res('geo', 'pass', 'geo-no-exclusion-found');
}

const detectFormat = text => {
  const remote = /удал[её]нн?|remote|из\s+любой\s+точки|work\s+from\s+anywhere/iu.test(text);
  const office = /(?<![\p{L}])офис|office|on-?site|в\s+офисе/iu.test(text);
  const hybrid = /гибрид|hybrid/iu.test(text);
  if (hybrid) return 'hybrid';
  if (remote && !office) return 'remote';
  if (office && !remote) return 'office';
  return remote && office ? 'mixed' : 'unknown';
};

// What a vacancy with an unclear format can turn out to be. Hybrid work includes an office, so the word «офис» does not contradict it.
const possibleFormats = (fields, text) => [...new Set([...fields, ...(text === 'mixed' ? ['remote', 'hybrid'] : text === 'unknown' || (text === 'office' && fields.has('hybrid')) ? [] : [text])])];

function workFormat(o, p, docs) {
  const allowed = p.work_format || [];
  if (!allowed.length) return res('work_format', 'skip', 'work-format-not-configured');
  let f = o.work_format, basis = 'field';
  const text = detectFormat(docs.map(d => `${d.title}\n${d.description || ''}`).join('\n'));
  const snapshots = o.snapshots?.length ? o.snapshots : [o];
  const fields = new Set(snapshots.map(s => s.work_format).filter(f => f && f !== 'unknown'));
  const cities = p.office_locations || [];
  const places = snapshots.map(s => s.location).filter(Boolean);
  const named = !cities.length || [...places, ...docs.flatMap(d => [d.title, d.description])].some(s => s && cities.some(c => termRegex(c).test(s)));
  if (fields.size > 1 || text === 'mixed' || (text !== 'unknown' && fields.size && !fields.has(text))) {
    // The doubt does not matter when the user accepts every possible answer.
    const possible = possibleFormats(fields, text);
    return fields.size && possible.every(x => allowed.includes(x) && (x === 'remote' || named))
      ? res('work_format', 'pass', 'work-format-match', { evidence: `${possible.join(' / ')} (field and text)` })
      : res('work_format', 'review', 'format-ambiguous');
  }
  if (f === 'unknown') { f = fields.values().next().value || text; basis = fields.size ? 'field' : 'text'; }
  if (f === 'unknown') return res('work_format', 'review', 'format-not-stated', { complete: false });
  if (allowed.includes(f) && f !== 'remote' && !named) return places.length
    ? res('work_format', 'block', 'office-elsewhere:' + places[0], { evidence: `${f}, ${places.join(' / ')}`, source_id: o.id })
    : res('work_format', 'review', 'office-location-unknown', { complete: false });
  return allowed.includes(f)
    ? res('work_format', 'pass', 'work-format-match', { evidence: `${f} (${basis})` })
    : res('work_format', 'block', 'work-format-mismatch:' + f, { evidence: `${f} (${basis})`, source_id: o.id });
}

function salary(o, p) {
  const s = checkSalary(o.salary, p);
  return res('salary', s.result, s.reason_code, { evidence: s.detail || null, source_id: o.salary ? o.id : null });
}

function globalBlockers(o, p, docs) {
  for (const e of p.employer_exclusions || []) {
    const excluded = (o.snapshots || [o]).find(s => s.company && normCompany(s.company) === normCompany(e));
    if (excluded) return res('global_blockers', 'block', 'employer-excluded:' + e, { evidence: excluded.company, source_id: excluded.id });
  }
  const list = p.user_blockers_global || [];
  if (!list.length && !(p.employer_exclusions || []).length) return res('global_blockers', 'skip', 'global-blockers-not-configured');
  const negatedOnly = [];
  for (const b of list) {
    const hits = findTerm(docs, b);
    const companyHit = o.company && termRegex(b).test(norm(o.company));
    if (!hits.length && !companyHit) continue;
    const real = hits.filter(h => !isNegated(h));
    if (real.length || companyHit) {
      const h = real[0];
      return res('global_blockers', 'block', 'blocker-global:' + b, { evidence: h ? quote(h.text, h.index, h.match.length) : o.company, source_id: h?.doc.id || o.id });
    }
    negatedOnly.push(b);
  }
  const incomplete = docs.every(d => d.description == null);
  if (negatedOnly.length) return res('global_blockers', 'review', 'global-blocker-negated:' + negatedOnly.join(','), { complete: !incomplete });
  return res('global_blockers', 'pass', incomplete ? 'checked-title-only' : 'no-global-blocker', { complete: !incomplete });
}

// The quote of the assessment stands exactly once in the text and contains this occurrence.
function covers(e, h) {
  const q = norm(e.quote), start = h.text.indexOf(q);
  return start >= 0 && h.text.lastIndexOf(q) === start && start <= h.index && h.index + h.match.length <= start + q.length;
}

// Required by its own sentence or by the title, not only by the section it stands in.
const explicitlyRequired = (h, c) => c === 'required' && (h.field === 'title' || REQUIRED_MARKERS.test(context(h).sentence));

// The title or the requirements ask for the user's main stack. A mention as a plus or background does not count.
// When the wording is unclear («has worked with other stacks like Vue»), the assessment may call it optional.
function asksForCoreStack(p, docs) {
  const core = (p.core_stack || []).map(t => t.toLowerCase());
  const readAsOptional = h => h.doc.evidence.some(e => e.criterion === 'skill' && e.classification === 'optional' && core.includes(e.term.toLowerCase()) && covers(e, h));
  return core.some(t => findTerm(docs, t).some(h => {
    const c = classifyOccurrence(h);
    return explicitlyRequired(h, c) || (['required', 'ambiguous'].includes(c) && !readAsOptional(h));
  }));
}

function techBlockers(o, p, docs) {
  const globals = new Set((p.user_blockers_global || []).map(s => s.toLowerCase()));
  const list = (p.user_blockers_tech || []).filter(t => !globals.has(t.toLowerCase()));
  if (!list.length) return res('tech_blockers', 'skip', 'tech-blockers-not-configured');
  // Such a vacancy stays visible: a blocked technology next to the main stack is at most a question for review.
  const hasCore = asksForCoreStack(p, docs);
  if (docs.every(d => d.description == null)) {
    if (!hasCore) for (const t of list) for (const d of docs) if (d.title && termRegex(t).test(d.title)) return res('tech_blockers', 'block', 'blocker-tech:' + t, { evidence: d.title, source_id: d.id });
    return res('tech_blockers', 'review', 'description-missing', { complete: false });
  }
  const ambiguous = [];
  for (const t of list) {
    const usable = docs.flatMap(d => d.evidence.filter(e => e.criterion === 'tech_blocker' && e.term.toLowerCase() === t.toLowerCase())
      .map(e => ({ ...e, source_id: d.id })));
    if (usable.some(e => ['ambiguous', 'required'].includes(e.classification))) ambiguous.push({ term: t, reason: 'semantic-ambiguous' });

    const hits = findTerm(docs, t);
    const classes = hits.map(h => {
      const found = classifyOccurrence(h);
      const c = hasCore && found === 'required' ? 'ambiguous' : found;
      // An annotation covers only this occurrence. Explicit requirements always win.
      if (explicitlyRequired(h, c)) return { h, c };
      const notes = usable.filter(e => e.source_id === h.doc.id && covers(e, h));
      if (notes.some(e => e.classification === 'required')) {
        if (c === 'optional' || c === 'negated' || notes.some(e => e.classification !== 'required')) return { h, c: 'ambiguous' };
        if (notes.some(e => e.quote.trim().length > h.match.length)) return { h, c: hasCore ? 'ambiguous' : 'required' };
      }
      return { h, c: notes.find(e => e.classification !== 'required')?.classification || c };
    });
    const required = classes.find(x => x.c === 'required');
    if (required) return res('tech_blockers', 'block', 'blocker-tech:' + t, { evidence: quote(required.h.text, required.h.index, required.h.match.length), source_id: required.h.doc.id });
    const amb = classes.find(x => x.c === 'ambiguous');
    if (amb) ambiguous.push({ term: t, reason: 'position-ambiguous', evidence: quote(amb.h.text, amb.h.index, amb.h.match.length), source_id: amb.h.doc.id });
  }
  if (ambiguous.length) return res('tech_blockers', 'review', 'borderline-blocker:' + [...new Set(ambiguous.map(a => a.term))].join(','), { evidence: ambiguous[0].evidence || null, source_id: ambiguous[0].source_id || null });
  return res('tech_blockers', 'pass', 'no-required-tech-blocker');
}

// Mirrors (aggregator cards, reposts) say nothing about the vacancy itself: only an open origin page does.
const aggregatorSources = p => new Set((p.platforms || [])
  .filter(x => typeof x === 'object' && x.kind === 'aggregator')
  .map(x => sourceIdOf(x.domains?.[0] || x.url || x.name)));
const isMirror = (s, aggregators) => s.is_repost || s.is_aggregator === true || aggregators.has(s.source_id);

// null when some snapshot is an original or a mirror with an open origin; otherwise the review reason.
export function originGap(o, p) {
  const snaps = o.snapshots?.length ? o.snapshots : [o];
  const aggregators = aggregatorSources(p);
  if (snaps.some(s => !isMirror(s, aggregators))) return null;
  const found = snaps.filter(s => s.origin?.url);
  if (!found.length) return 'origin-not-found';
  if (found.some(s => s.origin.page_status === 'ok')) return null;
  return found.every(s => s.origin.page_status === 'unchecked') ? 'origin-unchecked' : 'origin-unavailable';
}

function freshness(o, p, now) {
  const f = assessFreshness({ ...o, published_at: o.published_at_earliest ?? o.published_at }, p, now);
  const extra = { evidence: f.reasons.join('; '), detail: f };
  if (f.availability_status === 'closed') return res('freshness', 'block', 'freshness-closed', extra);
  for (const s of o.snapshots?.length ? o.snapshots : [o]) {
    const closed = s.availability?.closed_signal || s.origin?.closed_signal
      ? s.origin?.evidence || s.origin?.url || s.url || 'closed' : closedMarker(s.description || '');
    if (closed) return res('freshness', 'block', 'freshness-closed', { ...extra, evidence: closed, source_id: s.id });
  }
  if (f.age_status === 'stale') return res('freshness', 'block', 'freshness-stale', extra);
  const gap = originGap(o, p);
  if (gap) return res('freshness', 'review', gap, { ...extra, complete: false });
  if (f.age_status === 'invalid') return res('freshness', 'review', 'date-invalid', extra);
  if (f.age_status === 'unknown') return res('freshness', 'review', 'publication-date-unknown', { ...extra, complete: false });
  const verifiedOrigin = (o.snapshots || [o]).some(s => s.origin?.url && s.origin.page_status === 'ok' && !s.origin.closed_signal);
  if (f.availability_status === 'unknown' && !verifiedOrigin) return res('freshness', 'review', 'page-unchecked', { ...extra, complete: false });
  if (f.availability_status === 'unavailable' && !verifiedOrigin) return res('freshness', 'review', 'page-unavailable', extra);
  return res('freshness', 'pass', 'fresh', extra);
}

function history(o) {
  if (o.user_state === 'applied') return res('history', 'block', 'already-applied', { evidence: (o.seen_before_keys || []).join(', ') });
  if (o.user_state === 'dismissed') return res('history', 'block', 'dismissed-by-user', { evidence: (o.seen_before_keys || []).join(', ') });
  if (o.possible_duplicates?.length) return res('history', 'review', 'possible-duplicate', { evidence: o.possible_duplicates.map(d => d.opportunity_id).join(', ') });
  if (o.seen_before) return res('history', 'pass', 'seen-before');
  return res('history', 'pass', o.history_possible_matches?.length ? 'similar-to-history' : 'new');
}

const PERMIT_PATTERNS = [
  /(?:authori[sz]ed|eligible|right|permit(?:ted)?)\s+to\s+work\s+in\s+(?:the\s+)?([\p{L}][\p{L} .]{1,30})/giu,
  /разрешени\p{L}*\s+на\s+работу\s+в\s+([\p{L}][\p{L} ]{1,30})/giu,
  /(?:must|should)\s+(?:be\s+)?(?:based|located|reside)\s+in\s+(?:the\s+)?([\p{L}][\p{L} .]{1,30})/giu,
];

function workPermit(o, p, docs) {
  const have = (p.work_permit_countries || []).map(countryCode);
  if (!have.length) return res('work_permit', 'skip', 'work-permit-not-configured');
  const required = new Set((o.requirements?.work_permit_countries || []).map(countryCode));
  let evidence = null, source_id = null;
  for (const d of docs) for (const re of PERMIT_PATTERNS) for (const m of (d.description || '').matchAll(re)) {
    const word = m[1].trim().split(/\s+(?:and|or|и|или|,)\s+|[,.]/)[0];
    const code = countryCode(word);
    if (COUNTRY_ALIASES[code]) { required.add(code); evidence ??= quote(d.description, m.index, m[0].length); source_id ??= d.id; }
  }
  const missing = [...required].filter(c => !have.includes(c));
  return missing.length
    ? res('work_permit', 'review', 'work-permit-required:' + missing.join(','), { evidence, source_id })
    : res('work_permit', 'pass', required.size ? 'work-permit-ok' : 'no-permit-requirement-found');
}

const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2', 'native'];
const levelRank = l => LEVELS.indexOf(l === 'NATIVE' ? 'native' : l);

function english(o, p, docs) {
  if (!p.english_level) return res('english', 'skip', 'english-not-configured');
  let need = o.requirements?.english_level ? String(o.requirements.english_level).toUpperCase() : null, evidence = null, source_id = null;
  for (const d of docs) {
    const t = d.description || '';
    const m = /(?:english|английск\p{L}*)[^.\n]{0,40}?(?<![\p{L}\p{N}])(A1|A2|B1|B2|C1|C2)(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(A1|A2|B1|B2|C1|C2)(?![\p{L}\p{N}])[^.\n]{0,20}?(?:english|английск)/iu.exec(t)
      || /(native|fluent|advanced|upper[\s-]?intermediate|intermediate)\s+(?:level\s+of\s+)?english|english[^.\n]{0,15}(native|fluent|advanced|upper[\s-]?intermediate)|свободн\p{L}*\s+английск/iu.exec(t);
    if (!m) continue;
    const token = (m[1] || m[2] || m[0]).toLowerCase();
    const lvl = /^(a1|a2|b1|b2|c1|c2)$/.test(token) ? token.toUpperCase() : /native/.test(token) ? 'native' : /fluent|advanced|свободн/.test(token) ? 'C1' : /upper/.test(token) ? 'B2' : 'B1';
    if (!need || levelRank(lvl) > levelRank(need)) { need = lvl; evidence = quote(t, m.index, m[0].length); source_id = d.id; }
  }
  if (!need) return res('english', 'pass', 'no-english-requirement-found');
  return levelRank(need) > levelRank(p.english_level)
    ? res('english', 'review', `english-above-profile:${need}`, { evidence, source_id })
    : res('english', 'pass', 'english-ok', { evidence, source_id });
}

// Retain explicit language requirements. The agent identifies the primary language.
const LANGUAGE_NAMES = {
  de: ['German', 'Deutsch', 'немецк'], fr: ['French', 'Français', 'французск'], es: ['Spanish', 'Español', 'испанск'],
  pt: ['Portuguese', 'Português', 'португальск'], it: ['Italian', 'Italiano', 'итальянск'], nl: ['Dutch', 'Nederlands', 'нидерландск', 'голландск'],
  pl: ['Polish', 'Polski', 'польск'], cs: ['Czech', 'чешск'], sv: ['Swedish', 'шведск'], fi: ['Finnish', 'финск'], da: ['Danish', 'датск'],
  no: ['Norwegian', 'норвежск'], tr: ['Turkish', 'турецк'], uk: ['Ukrainian', 'украинск'], he: ['Hebrew', 'иврит'], ar: ['Arabic', 'арабск'],
  zh: ['Chinese', 'Mandarin', 'китайск'], ja: ['Japanese', 'японск'], ko: ['Korean', 'корейск'], hy: ['Armenian', 'армянск'],
  en: ['English', 'английск'], ru: ['Russian', 'русск'],
};
const LEVEL_BEFORE = '(?:fluent|native|business|professional|proficient|excellent|very\\s+good|good|strong|working|full|advanced|conversational|C1|C2|B1|B2)[\\s-]+(?:level\\s+(?:of\\s+)?)?';
const LEVEL_AFTER = '[\\s-]+(?:\\(?(?:C1|C2|B1|B2)\\)?|(?:is\\s+)?(?:required|mandatory|a\\s+must|essential)|speaking|speaker|fluency|proficiency|skills)';
// English names are proper nouns: lowercase «polish» / «german» in prose is not a language.
const nameRegex = name => /^[A-Z]/.test(name) ? `(?<![\\p{L}])${name}(?![\\p{L}])` : `(?<![\\p{L}])${name}\\p{L}*`;
const RU_LEVEL = /обязател|необходим|требуется|знание|владение|свободн|уверенн|разговорн|(?<![\p{L}\p{N}])(?:B1|B2|C1|C2)(?![\p{L}\p{N}])/iu;

function requiredLanguage(text, lang, inTitle) {
  for (const name of LANGUAGE_NAMES[lang]) {
    const n = nameRegex(name);
    if (inTitle) {
      const m = new RegExp(n, 'u').exec(text);
      if (m) return m;
      continue;
    }
    const patterns = /^[A-Z]/.test(name)
      ? [`(?<![\\p{L}])${LEVEL_BEFORE}${n}`, `${n}${LEVEL_AFTER}`, `(?:fluency|proficiency)\\s+in\\s+(?:\\p{L}+\\s+and\\s+)?${n}`, `[Mm]ust\\s+speak\\s+${n}`]
      : [`${n}[^.\\n]{0,25}язык|язык\\p{L}*\\s*[:\\-–—]?\\s*${n}`];
    if (!/^[A-Z]/.test(name)) patterns.push(`${n}\\s+(?:обязател|необходим|требуется|[BC][12])`, `(?:обязателен|требуется|необходим)\\s+${n}`);
    if (name === 'Deutsch') patterns.push('[Dd]eutschkenntnisse|(?:fließend\\p{L}*|verhandlungssicher\\p{L}*|sehr\\s+gute\\p{L}*)\\s+[Dd]eutsch|[Dd]eutsch\\s+(?:fließend|verhandlungssicher|auf\\s+C1)');
    for (const src of patterns) {
      for (const m of text.matchAll(new RegExp(src, /^[A-Z]/.test(name) ? 'gu' : 'giu'))) {
        const hit = { text, index: m.index, match: m[0], field: 'description' };
        const { sentence } = context(hit);
        if (OPTIONAL_MARKERS.test(sentence) || isNegated(hit) || sectionKind(hit) === 'optional') continue;
        if (/^[A-Z]/.test(name) || RU_LEVEL.test(sentence)) return m;
      }
    }
  }
  return null;
}

function language(o, p, docs) {
  const allowed = p.vacancy_languages || [];
  if (!allowed.length) return res('language', 'skip', 'language-not-configured');
  const foreign = Object.keys(LANGUAGE_NAMES).filter(l => !allowed.includes(l));
  for (const d of docs) {
    for (const [field, text] of [['title', d.title], ['description', d.description]]) {
      if (!text) continue;
      for (const l of foreign) {
        const m = requiredLanguage(text, l, field === 'title');
        if (m) return res('language', 'block', 'language-required:' + l, { evidence: quote(text, m.index, m[0].length), source_id: d.id });
      }
    }
  }
  const evidence = docs.flatMap(d => d.evidence.filter(e => e.criterion === 'language'));
  const foreignRequired = evidence.find(e => e.classification === 'required' && !allowed.includes(e.term));
  const primary = evidence.filter(e => e.classification === 'primary');
  if (foreignRequired) {
    const { term, quote, snapshot_id } = foreignRequired;
    const supported = LANGUAGE_NAMES[term]?.some(name => new RegExp(nameRegex(name), 'iu').test(quote));
    if (!supported || OPTIONAL_MARKERS.test(quote) || NEGATION_MARKERS.test(quote)) return res('language', 'review', 'language-unknown');
    return res('language', 'block', 'language-required:' + term, { evidence: quote, source_id: snapshot_id });
  }
  if (!primary.length) return res('language', 'review', 'language-unknown', { complete: false });
  if (primary.some(e => allowed.includes(e.term))) return res('language', 'pass', 'vacancy-language-ok');
  return res('language', 'block', 'vacancy-language:' + primary[0].term, { evidence: primary[0].quote });
}

export function evaluate(o, p, now = new Date(), input) {
  const docs = docsOf(o, p);
  const a = verifyAssessment(o, p, docs, input);
  for (const d of docs) d.evidence = a.evidence.filter(e => e.snapshot_id === d.id);
  const criteria = [
    experience(o, p, docs), role(o, p, docs, a), geo(o, p, docs), workFormat(o, p, docs), salary(o, p),
    globalBlockers(o, p, docs), techBlockers(o, p, docs), freshness(o, p, now), history(o),
    workPermit(o, p, docs), english(o, p, docs), language(o, p, docs), assessment(a, p), responseRoute(o),
  ];
  const blocks = criteria.filter(c => c.result === 'block');
  const review = criteria.filter(c => c.result === 'review' || !c.complete).map(c => c.reason_code);
  if (!docs.some(d => d.description?.trim())) review.push('description-missing');
  if (o.conflicts?.some(x => ['salary', 'work_format', 'company'].includes(x.field)
      && new Set(x.values.map(v => v.value).filter(v => v !== 'unknown')).size > 1)) review.push('source-conflict');
  if (o.company_applications?.some(a => a.similar)) review.push('applied-similar-role');
  return {
    decision: blocks.length ? 'block' : review.length ? 'needs_review' : 'pass',
    blocked_reason: blocks[0]?.reason_code || null,
    review_reasons: [...new Set(review)],
    criteria, evidence: a.evidence, assessment_summary: a.summary || null,
    evaluated_at: now.toISOString(),
  };
}

// List-level facts only. Unknown titles, languages, skills and missing salaries
// cannot eliminate a candidate before reading the page.
export function precheck(o, p, now) {
  if (['applied', 'dismissed'].includes(o.user_state)) return true;
  if (freshness(o, p, now).result === 'block') return true;
  if (o.snapshots.some(s => (p.role_exclusions || []).some(t => termRegex(t).test(s.title)))) return true;
  if (o.snapshots.some(s => s.company && (p.employer_exclusions || []).some(e => normCompany(e) === normCompany(s.company)))) return true;
  if (p.work_format?.length && o.snapshots.every(s => s.work_format !== 'unknown' && !p.work_format.includes(s.work_format))) return true;
  const docs = docsOf(o, p);
  if ([experience, workFormat].some(rule => rule(o, p, docs).result === 'block')) return true;
  return o.snapshots.every(s => s.salary && checkSalary(s.salary, p).result === 'block');
}
