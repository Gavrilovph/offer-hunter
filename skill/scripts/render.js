// Resume as HTML and PDF. The page has no scripts and no external resources; the PDF is printed by the installed Chrome without network access.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [CSS, COMPACT_CSS] = ['resume.css', 'resume-compact.css'].map(f => readFileSync(new URL(`../templates/${f}`, import.meta.url), 'utf8'));
const LABELS = {
  ru: { summary: 'О себе', experience: 'Опыт работы', projects: 'Свои проекты', skills: 'Навыки', education: 'Образование', certificates: 'Сертификаты', languages: 'Языки', now: 'настоящее время', basic: 'базово', native: 'родной' },
  en: { summary: 'Summary', experience: 'Experience', projects: 'Personal projects', skills: 'Skills', education: 'Education', certificates: 'Certificates', languages: 'Languages', now: 'Present', basic: 'basic', native: 'native' },
};

const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const pick = (text, language) => text?.[language] || text?.[language === 'ru' ? 'en' : 'ru'] || null;
const capital = s => s[0].toUpperCase() + s.slice(1);

// «БЭМ» has the alias «BEM»: an English resume shows the spelling without Cyrillic.
const skillName = (skill, language) => (language === 'en' && [skill.name, ...skill.aliases].find(n => !/\p{Script=Cyrillic}/u.test(n))) || skill.name;

export function monthName(ym, language) {
  const date = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5)) - 1, 1));
  return new Intl.DateTimeFormat(language, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date).replace(/\s*г\.$/, '');
}

// Contacts come as the user typed them: a handle, a bare address or a full link.
function contactLinks(contacts, language) {
  const bare = v => v.replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/$/, '');
  const site = v => ({ text: bare(v), href: 'https://' + bare(v) });
  const handle = v => bare(v).replace(/^(?:t\.me|telegram\.me)\//i, '').replace(/^@/, '');
  const { email, phone, telegram, linkedin, github, website } = contacts;
  return [
    pick(contacts.city, language) && { text: pick(contacts.city, language) },
    email && { text: email, href: 'mailto:' + email },
    phone && { text: phone, href: 'tel:' + phone.replace(/[^\d+]/g, '') },
    telegram && { text: '@' + handle(telegram), href: 'https://t.me/' + handle(telegram) },
    ...[linkedin, github, website].filter(Boolean).map(site),
  ].filter(Boolean);
}

export function resumeHtml({ compact = false, language, contacts, title, summary, roles, projects, skills, education, certificates, languages }) {
  const L = LABELS[language];
  const section = (name, body, cls = 'plain') => (body ? `<section class="${cls}"><h2>${L[name]}</h2>\n${body}</section>\n` : '');
  const list = items => (items.length ? `<ul>${items.map(i => `<li>${esc(i)}</li>`).join('\n')}</ul>` : '');
  const lines = items => items.map(i => `<p>${esc(i)}</p>`).join('\n');
  const role = r => `<div class="role"><div class="role-head"><h3>${esc([pick(r.title, language), r.employer].join(', '))}</h3><span class="dates">${esc(`${capital(monthName(r.start, language))} – ${r.end ? monthName(r.end, language) : L.now}`)}</span></div>
${r.location && pick(r.location, language) ? `<p class="dates">${esc(pick(r.location, language))}</p>` : ''}${list(r.bullets)}</div>`;
  const languageName = code => capital(new Intl.DisplayNames([language], { type: 'language' }).of(code));
  const name = pick(contacts.name, language) || '';
  return `<!DOCTYPE html>
<html lang="${language}"><head><meta charset="utf-8"><title>${esc([name, title].filter(Boolean).join(' – '))}</title><style>${CSS}${compact ? COMPACT_CSS : ''}</style></head><body>
<header><h1>${esc(name)}</h1><p class="position">${esc(title)}</p>
<p class="contacts">${contactLinks(contacts, language).map(c => (c.href ? `<a href="${esc(c.href)}">${esc(c.text)}</a>` : esc(c.text))).join(' · ')}</p></header>
${section('summary', `<p>${esc(summary.join(' '))}</p>`)}${section('skills', skills.map(g => `<p><strong>${esc(g.title)}:</strong> ${esc(g.items.map(s => skillName(s, language) + (s.level === 'basic' ? ` (${L.basic})` : '')).join(', '))}</p>`).join('\n'), 'skills')}${section('experience', roles.map(role).join('\n'), 'roles')}${section('projects', list(projects))}${section('education', lines(education.map(e => [pick(e.degree, language), pick(e.institution, language), e.year].filter(Boolean).join(', '))))}${section('certificates', lines(certificates.map(c => [c.title, c.issuer, c.date && monthName(c.date, language)].filter(Boolean).join(', '))))}${section('languages', lines(languages.map(l => `${languageName(l.code)}: ${l.level === 'native' ? L.native : l.level}`)))}</body></html>
`;
}

const CHROME = {
  darwin: ['Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser'].map(n => `/Applications/${n}.app/Contents/MacOS/${n}`),
  linux: ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
  win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
};
export const findChrome = () => (CHROME[process.platform] || []).find(existsSync) ?? null;

// A separate empty browser profile: the user's own Chrome, its sign-ins and history are not touched.
export function printPdf(htmlPath, pdfPath, chrome = findChrome()) {
  if (!chrome) throw new Error('Chrome is not installed, so the PDF cannot be printed');
  const profile = mkdtempSync(join(tmpdir(), 'jso-chrome-'));
  try {
    rmSync(pdfPath, { force: true });
    spawnSync(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
      `--user-data-dir=${profile}`, '--no-pdf-header-footer', `--print-to-pdf=${pdfPath}`, pathToFileURL(htmlPath).href], { timeout: 60000, stdio: 'ignore' });
    const pdf = existsSync(pdfPath) ? readFileSync(pdfPath, 'latin1') : '';
    if (!pdf.startsWith('%PDF-')) throw new Error('Chrome did not print the PDF');
    return { pages: (pdf.match(/\/Type\s*\/Page(?![\w])/g) || []).length };
  } finally { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}
