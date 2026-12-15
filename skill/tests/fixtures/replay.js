import { normalizeVacancy } from '../../scripts/normalize.js';
import { dedupVacancies } from '../../scripts/dedup.js';
import { assessmentHash, indexAssessments } from '../../scripts/assessment.js';

export const now = new Date('2026-12-10T12:00Z');
export function inputFor({ raw, text, profile }) {
  const p = { job_title: 'Системный аналитик', work_format: ['remote'], geo_exclusions: ['RU-only'], user_blockers_tech: ['SAP'], ...profile };
  const vacancy = { platform: 'hh', url: 'https://hh.ru/vacancy/1', title: p.job_title, page_status: 'ok',
    response_route: 'page', work_format: 'remote', published_at: '2026-12-09', full_description: text, ...raw };
  return { p, vacancy };
}

export function sample(tc) {
  const { text, assessment } = tc;
  const { p, vacancy } = inputFor(tc);
  const v = normalizeVacancy(vacancy, { now });
  const o = dedupVacancies([v], p.history).opportunities[0];
  const role = assessment.role || 'match';
  const quote = text?.split('. ')[0].trim() || v.title;
  const a = { opportunity_id: o.opportunity_id, input_hash: assessmentHash(o,p), role,
    requirements: assessment.requirements || 'match', summary: 'Оценка требований',
    evidence: [{ snapshot_id: v.id, criterion: 'role', classification: role, quote },
      { snapshot_id: v.id, criterion: 'requirements', classification: assessment.requirements || 'match', quote }] };
  if (assessment.language) a.evidence.push({ snapshot_id: v.id, criterion: 'language', classification: 'primary', term: assessment.language, quote: text });
  const index = indexAssessments({ schema_version: 1, assessments: [a] }, [o]);
  return { o, p, a: index.get(o.opportunity_id) };
}
