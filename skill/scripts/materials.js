#!/usr/bin/env node
// Resume, letter and answers for one vacancy, built only from confirmed facts. Offline: nothing is sent.
// node scripts/materials.js <data_dir> context <vacancy_id>   the vacancy, the facts that may be used and the gaps
// node scripts/materials.js <data_dir> build [--overwrite]    a plan on stdin (schemas/materials-plan.schema.json)
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkText, hasNegation, isAboutCandidate } from './claims.js';
import { identityKeys, normCompany } from './dedup.js';
import { CONFIRMABLE, experienceYears, usable } from './facts.js';
import { activeFeedback, loadFeedback } from './feedback.js';
import { pageUrl, verifiedContact } from './normalize.js';
import { assertAllowed } from './permissions.js';
import { FILES, STORE } from './pipeline.js';
import { findChrome, printPdf, resumeHtml } from './render.js';
import { runsDir } from './state.js';
import { atomicWrite, readJson, readJsonl, sha256, writeJson } from './storage.js';
import { norm, termRegex } from './text.js';
import { loadFacts } from './user-profile.js';
import { assertValid } from './validate.js';

const EXPERIENCE = '{experience}';
const MAX_PAGES = 2;
const both = text => [text?.ru, text?.en].filter(Boolean);
const spellings = skill => [skill.name, ...skill.aliases];
const mentions = (text, terms) => terms.some(t => termRegex(t).test(norm(text)));

// The newest saved version of the vacancy with its assessment.
function findVacancy(dataDir, id) {
  const { records } = readJsonl(join(dataDir, STORE.vacancies));
  const vacancy = records.filter(r => r.type === 'observation' && r.vacancy.id === id).at(-1)?.vacancy;
  if (!vacancy) throw new Error(`no saved vacancy "${id}"`);
  const decisions = records.filter(r => r.type === 'decision' && r.member_ids?.includes(id)).reverse();
  let assessment = null;
  for (const { run_id, opportunity_id } of decisions) {
    const file = join(runsDir(dataDir), run_id, FILES.assessments);
    assessment ??= existsSync(file) ? readJson(file).assessments.find(a => a.opportunity_id === opportunity_id) ?? null : null;
  }
  return { vacancy, keys: [...new Set([...identityKeys(vacancy), ...decisions.flatMap(d => d.identity_keys || [d.opportunity_id])])], assessment };
}

// The same vacancy is never applied to twice. Another role in the same company is the user's decision.
function previousApplications(dataDir, { vacancy, keys }) {
  const applied = activeFeedback(loadFeedback(dataDir)).filter(r => r.type === 'applied');
  const same = applied.find(r => keys.includes(r.opportunity_id));
  if (same) throw new Error(`already applied: ${same.company || ''} ${same.title || ''} ${same.note || ''}`.trim());
  return applied.filter(r => r.company && vacancy.company && normCompany(r.company) === normCompany(vacancy.company)).map(r => ({ company: r.company, title: r.title, note: r.note }));
}

// What the vacancy requires and the confirmed facts do not show. Counted by the program, so a weak match cannot be hidden.
export function gapsOf({ vacancy, assessment }, registry, now) {
  const skills = usable(registry, 'skills');
  const required = new Map((assessment?.evidence || []).filter(e => e.criterion === 'skill' && e.classification === 'required').map(e => [norm(e.term).toLowerCase(), e]));
  const gaps = [...required.values()].flatMap(({ term, quote }) => {
    const skill = skills.find(s => mentions(term, spellings(s)) || spellings(s).some(x => mentions(x, [term])));
    return skill && skill.level !== 'basic' ? [] : [{ requirement: term, status: skill ? 'basic' : 'missing', quote }];
  });
  const years = experienceYears(registry, now), min = vacancy.requirements?.experience_years_min;
  if (min != null && (years ?? 0) < min) gaps.unshift({ requirement: 'experience', status: 'less', years_required: min, years_confirmed: years ?? 0 });
  return gaps;
}

export function contextOf(dataDir, vacancyId, now) {
  const found = findVacancy(dataDir, vacancyId), { vacancy } = found, registry = loadFacts(dataDir);
  const other = previousApplications(dataDir, found);
  const bare = ({ confirmed, rejected_at, source_ids, ...x }) => x;
  return {
    vacancy: {
      id: vacancy.id, title: vacancy.title, company: vacancy.company, url: pageUrl(vacancy), published_at: vacancy.published_at, checked_at: vacancy.verified_at,
      location: vacancy.location, work_format: vacancy.work_format, contacts: (vacancy.contacts || []).filter(verifiedContact).map(c => c.value), text: vacancy.description,
    },
    opportunity_id: found.keys[0],
    other_applications_to_company: other,
    gaps: gapsOf(found, registry, now),
    experience_years: experienceYears(registry, now),
    ...Object.fromEntries(CONFIRMABLE.map(k => [k, usable(registry, k).map(bare)])),
    never_claim: registry.never_claim.map(({ id, text }) => ({ id, text })),
  };
}

const plural = (n, one, few, many) => (n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? few : many);
export function experienceText(years, language) {
  const full = Math.floor(years);
  if (full === years) return language === 'ru' ? `${full} ${plural(full, 'год', 'года', 'лет')}` : `${full} ${full === 1 ? 'year' : 'years'}`;
  if (full >= 1) return language === 'ru' ? `больше ${full} ${plural(full, 'года', 'лет', 'лет')}` : `over ${full} ${full === 1 ? 'year' : 'years'}`;
  const months = Math.max(1, Math.round(years * 12));
  return language === 'ru' ? `${months} ${plural(months, 'месяц', 'месяца', 'месяцев')}` : `${months} ${months === 1 ? 'month' : 'months'}`;
}

// Every statement with the facts behind it and what is wrong with it.
export function reviewPlan(plan, registry, vacancy) {
  const skills = usable(registry, 'skills');
  const items = new Map(CONFIRMABLE.flatMap(kind => usable(registry, kind).map(x => [x.id, { kind, ...x }])));
  for (const x of registry.never_claim) items.set(x.id, { kind: 'never_claim', ...x });
  const skillText = names => skills.filter(s => names.includes(s.name)).flatMap(spellings);
  const TEXTS = {
    facts: x => [...both(x.text), ...skillText(x.skills)], skills: spellings, languages: x => [x.level], certificates: x => [x.title, x.issuer], never_claim: x => [x.text],
    roles: x => [...both(x.title), ...both(x.location), x.employer, x.start.slice(0, 4), x.end?.slice(0, 4)], education: x => [...both(x.degree), ...both(x.institution), x.year],
  };
  const textsOf = x => TEXTS[x.kind](x).filter(Boolean).map(String);
  const label = x => [x.text, x.title, x.degree, x.name, x.level].filter(Boolean).map(v => v[plan.language] ?? v.ru ?? v.en ?? v)[0];
  const statements = [];
  const report = (where, value, type) => statements.push({ where, text: '', facts: [], problems: [{ type, value }] });

  const check = (where, { text, facts = [] }, roleId) => {
    const plain = text.replaceAll(EXPERIENCE, ''), cited = facts.map(id => items.get(id)).filter(Boolean);
    const problems = facts.filter(id => !items.has(id)).map(value => ({ type: 'not_confirmed', value }));
    const add = (type, value) => problems.push({ type, value });
    if (facts.length) {
      problems.push(...checkText(plain, { sources: cited.flatMap(textsOf), allowed: [vacancy.company || ''], language: plan.language }));
      // An achievement stays with the job it was made in.
      const roleIds = roleId !== undefined ? [roleId] : cited.filter(x => x.kind === 'roles').map(x => x.id);
      if (roleIds.length) for (const x of cited) if (x.kind === 'facts' && !roleIds.includes(x.role_id)) add('another_role', x.id);
      const denied = cited.filter(x => x.kind === 'never_claim');
      if (denied.length && !hasNegation(plain)) add('never_claim', denied.map(x => x.text).join('; '));
      for (const s of skills) {
        if (s.level !== 'basic' || !mentions(plain, spellings(s))) continue;
        if (text.includes(EXPERIENCE)) add('experience_with_basic_skill', s.name);
        else if (!denied.length && !cited.some(x => x.skills?.includes(s.name))) add('basic_skill_without_fact', s.name);
      }
      if (text.includes(EXPERIENCE) && !cited.some(x => x.relevant)) add('experience_without_role', text);
    } else {
      if (isAboutCandidate(plain) || text.includes(EXPERIENCE)) add('needs_facts', text);
      // The vacancy's requirements are not a source: a technology without facts would read as the candidate's skill.
      problems.push(...checkText(plain, { sources: [vacancy.title, vacancy.company].filter(Boolean), language: plan.language }));
    }
    statements.push({ where, text, facts: cited.map(x => ({ id: x.id, text: label(x) })), problems });
  };

  const roleSeen = new Set();
  plan.summary.forEach((c, i) => check(`summary ${i + 1}`, c));
  for (const { id, bullets } of plan.roles) {
    if (items.get(id)?.kind !== 'roles') report('roles', id, 'not_confirmed');
    if (roleSeen.has(id)) report('roles', id, 'repeated_role');
    roleSeen.add(id);
    bullets.forEach((c, i) => check(`${id} ${i + 1}`, c, id));
  }
  (plan.projects || []).forEach((c, i) => check(`projects ${i + 1}`, c, null));
  for (const { title, ids } of plan.skills) {
    for (const { type, value } of checkText(title, { sources: [], language: plan.language })) report(`skills "${title}"`, value, type);
    for (const id of ids) if (items.get(id)?.kind !== 'skills') report(`skills "${title}"`, id, 'not_confirmed');
  }
  plan.letter.forEach((paragraph, p) => paragraph.forEach((s, i) => check(`letter ${p + 1}.${i + 1}`, s)));
  (plan.answers || []).forEach(({ answer }, a) => answer.forEach((s, i) => check(`answer ${a + 1}.${i + 1}`, s)));
  return statements;
}

const slug = s => norm(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40) || 'vacancy';

// A vacancy keeps one folder: a rebuild replaces the files in it.
function folderFor(dataDir, vacancy, now) {
  const root = join(dataDir, 'applications');
  const known = existsSync(root) ? readdirSync(root).find(d => existsSync(join(root, d, 'manifest.json')) && readJson(join(root, d, 'manifest.json')).vacancy_id === vacancy.id) : null;
  return join(root, known || `${now.toISOString().slice(0, 10)}-${slug(vacancy.company || vacancy.title)}-${slug(vacancy.id)}`);
}

// Files the user edited after the last build are not replaced silently.
function editedFiles(dir) {
  const manifest = join(dir, 'manifest.json');
  if (!existsSync(manifest)) return [];
  return Object.entries(readJson(manifest).files).filter(([f, hash]) => existsSync(join(dir, f)) && sha256(readFileSync(join(dir, f))) !== hash).map(([f]) => f);
}

const GAP_RU = { basic: () => 'базовый уровень', missing: () => 'в подтверждённых фактах нет', less: g => `требуется от ${g.years_required} лет, подтверждено ${g.years_confirmed}` };
const PLACE_RU = { summary: 'О себе', projects: 'Свои проекты', letter: 'Письмо', answer: 'Ответ' };
const cell = s => String(s).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
const reviewMd = (statements, gaps, roles) => {
  const place = where => where.replace(/^\S+/, w => PLACE_RU[w] || roles.find(r => r.id === w)?.employer || w);
  return `# Проверка материалов

| Где | Написано | Подтверждённый факт |
|---|---|---|
${statements.map(s => `| ${place(s.where)} | ${cell(s.text)} | ${s.facts.map(f => cell(f.text)).join('<br>') || '—'} |`).join('\n')}

## Чего не хватает под требования

${gaps.map(g => `- ${g.requirement === 'experience' ? 'Опыт' : g.requirement}: ${GAP_RU[g.status](g)}`).join('\n') || 'Пробелов не найдено.'}
`;
};

export function build(dataDir, plan, { now = new Date(), chrome = findChrome(), overwrite = false } = {}) {
  assertAllowed('generate_drafts');
  assertValid('materials-plan', plan);
  const found = findVacancy(dataDir, plan.vacancy_id), { vacancy } = found, registry = loadFacts(dataDir);
  const other = previousApplications(dataDir, found);
  const statements = reviewPlan(plan, registry, vacancy);
  const problems = statements.filter(s => s.problems.length).map(({ where, text, problems }) => ({ where, text, problems }));
  if (problems.length) return { built: false, problems };

  const dir = folderFor(dataDir, vacancy, now), edited = editedFiles(dir);
  if (edited.length && !overwrite) throw new Error(`edited by hand after the last build: ${edited.join(', ')}. Ask the user, then repeat with --overwrite`);

  const { language } = plan, years = experienceYears(registry, now);
  const fill = text => text.replaceAll(EXPERIENCE, experienceText(years ?? 0, language)).trim();
  const roles = usable(registry, 'roles').sort((a, b) => b.start.localeCompare(a.start)), skills = new Map(usable(registry, 'skills').map(s => [s.id, s]));
  const title = (roles.find(r => r.relevant) || roles[0]).title;
  const contactsFile = join(dataDir, 'profile', 'contacts.json'), contacts = existsSync(contactsFile) ? readJson(contactsFile) : {};
  const resume = {
    language, contacts, title: title[language] || title.ru || title.en, summary: plan.summary.map(s => fill(s.text)),
    roles: roles.map(r => ({ ...r, bullets: (plan.roles.find(x => x.id === r.id)?.bullets || []).map(b => fill(b.text)) })),
    projects: (plan.projects || []).map(b => fill(b.text)), skills: plan.skills.map(g => ({ title: g.title, items: g.ids.map(id => skills.get(id)) })),
    education: usable(registry, 'education'), certificates: usable(registry, 'certificates'), languages: usable(registry, 'languages'),
  };

  const name = contacts.name?.[language] || contacts.name?.en || contacts.name?.ru;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = [norm(contacts.name?.en || '').replace(/[^\p{L}\p{N}]+/gu, '_'), 'CV', language.toUpperCase()].filter(Boolean).join('_');
  const text = sentences => sentences.map(s => fill(s.text)).join(' ');
  const gaps = gapsOf(found, registry, now);
  const files = {
    'posting.md': `# ${vacancy.title}\n\n${[vacancy.company, pageUrl(vacancy), vacancy.published_at].filter(Boolean).join(' · ')}\n\n${vacancy.description || ''}\n`,
    'resume.html': resumeHtml(resume),
    'letter.md': [...plan.letter.map(text), name].filter(Boolean).join('\n\n') + '\n',
    ...(plan.answers?.length ? { 'answers.md': plan.answers.map(a => `**${a.question}**\n\n${text(a.answer)}\n`).join('\n') } : {}),
    'review.md': reviewMd(statements.map(s => ({ ...s, text: fill(s.text) })), gaps, roles),
  };
  for (const [file, content] of Object.entries(files)) atomicWrite(join(dir, file), content);
  const warnings = other.map(a => `earlier application to this company: ${a.title}`);
  const pdf = `${base}.pdf`;
  let pages = null;
  try {
    const print = () => printPdf(join(dir, 'resume.html'), join(dir, pdf), chrome).pages;
    pages = print();
    if (pages > 1) { atomicWrite(join(dir, 'resume.html'), resumeHtml({ ...resume, compact: true })); pages = print(); }
    if (pages > MAX_PAGES) warnings.push(`the resume takes ${pages} pages`);
  } catch (e) { warnings.push(e.message); }
  const used = [...new Set(statements.flatMap(s => s.facts.map(f => f.id)))];
  writeJson(join(dir, 'manifest.json'), {
    schema_version: 1, vacancy_id: vacancy.id, identity_keys: found.keys, company: vacancy.company, title: vacancy.title, url: pageUrl(vacancy), language,
    created_at: now.toISOString(), vacancy_hash: sha256(vacancy.description || ''), fact_ids: used, plan,
    files: Object.fromEntries([...Object.keys(files), ...(pages ? [pdf] : [])].map(f => [f, sha256(readFileSync(join(dir, f)))])),
  });
  return { built: true, dir, pdf: pages ? pdf : null, pages, gaps, warnings, statements: statements.map(({ where, text, facts }) => ({ where, text: fill(text), facts: facts.map(f => f.id) })) };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [dir, command, ...rest] = process.argv.slice(2).filter(a => a !== '--overwrite'), [id] = rest, overwrite = process.argv.includes('--overwrite');
  if (!dir || !(command === 'build' || (command === 'context' && id))) {
    console.error('usage: node scripts/materials.js <data_dir> <context <vacancy_id> | build [--overwrite]>, the plan for build is JSON on stdin');
    process.exit(1);
  }
  try {
    const out = command === 'context' ? contextOf(resolve(dir), id, new Date()) : build(resolve(dir), JSON.parse(readFileSync(0, 'utf8')), { overwrite });
    console.log(JSON.stringify(out, null, 1));
    if (out.built === false) process.exitCode = 3;
  } catch (e) { console.error(`${e.name}: ${e.message}`); process.exit(2); }
}
