// Neutral synthetic resume draft (not a real user's data).
const t = (ru, en) => ({ ru, en });
export const RESUME_DRAFT = Object.freeze({
  sources: [{ file: 'resume.pdf', kind: 'resume', sha256: 'a'.repeat(64) }],
  roles: [
    { ref: 'acme', employer: 'Acme', title: t('Frontend-разработчик', 'Frontend Developer'), start: '2024-01', end: null, relevant: true },
    { ref: 'shop', employer: 'Shop', title: t('Контент-менеджер', 'Content Manager'), start: '2020-01', end: '2022-12', relevant: false },
  ],
  skills: [
    { name: 'Vue 3', aliases: ['Vue', 'Vue.js'], level: 'working' },
    { name: 'TypeScript', aliases: ['TS'], level: null },
  ],
  facts: [
    { role_ref: 'acme', text: t('Ускорил сборку на 40%', 'Made builds 40% faster'), skills: ['Vue 3'] },
    { role_ref: null, text: t('Веду задачи от макета до релиза', null), skills: [] },
  ],
  education: [{ institution: t('Колледж', 'College'), degree: t('Техник', 'Technician'), year: 2011 }],
  certificates: [{ issuer: 'Issuer', title: 'Course', date: '2025-06' }],
  languages: [{ code: 'en', level: 'C1' }],
  never_claim: [{ text: 'Commercial React' }],
  questions: [{ about: ['skill:TypeScript'], ask: 'TypeScript — базовый уровень или рабочий?' }],
});
