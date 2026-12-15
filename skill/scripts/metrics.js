import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from './storage.js';
import { runsDir, statePath } from './state.js';

import { pageUrl } from './normalize.js';
import { normUrl } from './dedup.js';
import { queryChecked } from './sources.js';
import { setting, STATUS_RU } from './config.js';
const count = (list, key) => list.reduce((acc, x) => ({ ...acc, [key(x)]: (acc[key(x)] || 0) + 1 }), {});
const sourceCounts = (s = {}) => ({
  status: s.status ?? null, pages: s.pages ?? null, opened_pages: s.opened_pages ?? null, found: s.found ?? null,
  opportunities: 0, pass: 0, needs_review: 0, block: 0, also_seen: 0,
});

// Attribution: an opportunity counts once, for its representative source; other sources it was
// seen in are reported separately (also_seen), so totals are never inflated.
export function runMetrics({ plan = [], normalized, opportunities, filtered, ledger, applyResults = [], state, now }) {
  const bySource = Object.create(null);
  for (const s of ledger.sources) bySource[s.source_id] = sourceCounts(s);
  for (const r of filtered.results) {
    const m = bySource[r.source_id] ||= sourceCounts();
    m.opportunities++;
    m[r.evaluation.decision]++;
    for (const other of new Set((r.seen_in || []).map(x => x.source_id))) {
      if (other !== r.source_id) (bySource[other] ||= sourceCounts()).also_seen++;
    }
  }
  const planned = plan.filter(p => p.mode !== 'not_scheduled');
  const tasks = planned.flatMap(p => {
    const row = ledger.sources.find(s => s.source_id === p.source_id);
    return p.queries?.length ? p.queries.map(q => queryChecked(row, row?.queries?.find(r => r.key === q.key)))
      : [row?.status === 'checked'];
  });
  const uniqueLinks = check => new Set(normalized.vacancies.filter(check).map(v => normUrl(pageUrl(v))).filter(Boolean)).size;
  const raw = normalized.vacancies.length + normalized.rejected.length;
  // Listing batches and distinct verified URLs are not page loads. Keep unknown
  // totals explicit when the agent or an older ledger supplied no count.
  const missingCounts = Object.keys(bySource).filter(id => bySource[id].opened_pages == null &&
    !['not_scheduled', 'not_checked'].includes(bySource[id].status));
  return {
    raw,
    planned_tasks: tasks.length, checked_tasks: tasks.filter(Boolean).length,
    listing_pages: ledger.sources.reduce((n, s) => n + (s.pages || 0), 0),
    opened_pages: missingCounts.length ? null : ledger.sources.reduce((n, s) => n + (s.opened_pages ?? 0), 0),
    missing_page_counts: missingCounts,
    reused_checks: normalized.vacancies.filter(v => v.link_cache_hit).length,
    enriched_urls: uniqueLinks(v => v.enrichment_attempted),
    cached_urls: uniqueLinks(v => v.link_cache_hit),
    origins: new Set(normalized.vacancies.map(v => normUrl(v.origin?.url)).filter(Boolean)).size,
    origin_checks: new Set(normalized.vacancies.filter(v => v.origin?.verified_at && v.origin.page_status !== 'unchecked')
      .map(v => normUrl(v.origin.url)).filter(Boolean)).size,
    new_opportunities: filtered.results.filter(r => !r.seen_before).length,
    unassessed: filtered.summary.unassessed || 0,
    review_reasons: filtered.summary.review_reasons || {},
    phase_seconds: Object.fromEntries(Object.entries(state.phases).filter(([, p]) => p.started_at && p.finished_at)
      .map(([k, p]) => [k, (Date.parse(p.finished_at) - Date.parse(p.started_at)) / 1000])),
    normalized: normalized.vacancies.length,
    rejected: normalized.rejected.length,
    unique_records: opportunities.stats.unique_records,
    opportunities: filtered.results.length,
    duplicates: normalized.vacancies.length - filtered.results.length,
    possible_duplicate_pairs: opportunities.stats.possible_duplicate_pairs,
    pass: filtered.summary.pass, needs_review: filtered.summary.needs_review, block: filtered.summary.block,
    blocked_reasons: filtered.summary.blocked_reasons || {},
    drafts: applyResults.filter(a => a.cover_letter_draft?.trim()).length,
    sent: 0,
    sources: bySource,
    sources_incomplete: ledger.sources.filter(s => ['partial', 'unavailable', 'not_checked', 'unsupported'].includes(s.status)).map(s => s.source_id),
    elapsed_seconds: Math.round((now - new Date(state.created_at)) / 1000),
  };
}

// Weekly / monthly view over completed and partial runs.
export function aggregateMetrics(dataDir, { now = new Date(), days = 7 } = {}) {
  const dir = runsDir(dataDir);
  const from = new Date(now - days * 864e5);
  const runs = (existsSync(dir) ? readdirSync(dir) : [])
    .filter(id => existsSync(statePath(join(dir, id))))
    .map(id => readJson(statePath(join(dir, id))))
    .filter(s => s.metrics && new Date(s.created_at) >= from && new Date(s.created_at) <= now);
  const sum = key => runs.reduce((n, s) => n + (s.metrics[key] || 0), 0);
  const sources = {};
  const reasons = {};
  for (const s of runs) {
    for (const [id, m] of Object.entries(s.metrics.sources)) {
      const t = sources[id] ||= { runs: 0, opportunities: 0, pass: 0, needs_review: 0, block: 0, incomplete_runs: 0 };
      t.runs++; t.opportunities += m.opportunities; t.pass += m.pass; t.needs_review += m.needs_review; t.block += m.block;
      if (s.metrics.sources_incomplete.includes(id)) t.incomplete_runs++;
    }
    for (const [k, n] of Object.entries(s.metrics.blocked_reasons)) reasons[k] = (reasons[k] || 0) + n;
  }
  const raw = sum('raw');
  const unmeasured = runs.filter(s => s.metrics.opened_pages == null).length;
  return {
    from: from.toISOString(), to: now.toISOString(), runs: runs.length,
    runs_by_status: count(runs, s => s.status),
    planned_tasks: sum('planned_tasks'), checked_tasks: sum('checked_tasks'), enriched_urls: sum('enriched_urls'), cached_urls: sum('cached_urls'),
    new_opportunities: sum('new_opportunities'), origins: sum('origins'), unassessed: sum('unassessed'), listing_pages: sum('listing_pages'),
    origin_checks: sum('origin_checks'), rejected: sum('rejected'),
    opened_pages: unmeasured ? null : sum('opened_pages'), runs_without_page_counts: unmeasured,
    reused_checks: runs.every(s => s.metrics.reused_checks != null) ? sum('reused_checks') : null,
    raw, opportunities: sum('opportunities'), pass: sum('pass'), needs_review: sum('needs_review'), block: sum('block'),
    duplicate_share: raw ? +(sum('duplicates') / raw).toFixed(3) : null,
    avg_elapsed_seconds: runs.length ? Math.round(sum('elapsed_seconds') / runs.length) : null,
    top_blocked_reasons: Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 10),
    sources,
    note: 'opportunities are counted once per run for their representative source; the same vacancy in several runs is counted in each run',
  };
}

// Markdown row for job-search-data/run-journal.md, derived only from structured run data.
export function journalEntry({ state, ledger, metrics, profile, timeZone = 'UTC' }) {
  const fmt = iso => new Intl.DateTimeFormat('ru-RU', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
  const nextFull = profile.last_full_discovery_date
    ? new Date(Date.parse(profile.last_full_discovery_date) + setting(profile, 'discovery_interval_days') * 864e5).toISOString().slice(0, 10) : '—';
  const rows = [
    ['Запуск', `${state.run_id} (${state.status})`],
    ['Старт – конец', `${fmt(state.created_at)} – ${fmt(state.updated_at)} (${timeZone}), ${Math.round(metrics.elapsed_seconds / 60)} мин`],
    ['Реестр источников', ledger.sources.map(s => `${s.name}: ${STATUS_RU[s.status]}${s.found != null ? `, найдено ${s.found}` : ''}${s.reason ? ` (${s.reason})` : ''}`).join('; ') || '—'],
    ['По площадкам', Object.entries(metrics.sources).map(([id, m]) => `${id}: ${m.opportunities} уник., ${m.pass} подходят, ${m.needs_review} на проверку, ${m.block} блок.`).join('; ') || '—'],
    ['Покрытие', `задачи ${metrics.checked_tasks}/${metrics.planned_tasks}, страниц выдачи ${metrics.listing_pages}, обогащено URL ${metrics.enriched_urls}, из кеша ${metrics.cached_urls}, оригиналов ${metrics.origins}`],
    ['Загрузки страниц', metrics.opened_pages ?? 'Неполные данные — ' + metrics.missing_page_counts.join(', ')],
    ['Качество', `новых ${metrics.new_opportunities}, без подтверждённой оценки ${metrics.unassessed}`],
    ['Воронка', `сырых ${metrics.raw} → отклонено ${metrics.rejected} → уникальных ${metrics.opportunities} (дублей ${metrics.duplicates}, возможных дублей ${metrics.possible_duplicate_pairs})`],
    ['Действия', `Stage 1: отправлено 0; черновиков ${metrics.drafts}; ручных ${metrics.pass + metrics.needs_review}`],
    ['Итоги', `подходят ${metrics.pass}; на проверку ${metrics.needs_review}; заблокировано ${metrics.block}`],
    ['Ошибки / блокировки', state.errors.map(e => `${e.phase}: ${e.error}`).join('; ') || '—'],
    ['Неполные источники', metrics.sources_incomplete.join(', ') || '—'],
    ['Следующая полная проверка', nextFull],
  ];
  return [`### ${state.run_id}`, '', '| Поле | Значение |', '|---|---|', ...rows.map(([k, v]) => `| ${k} | ${String(v).replace(/[\r\n]+/g, ' ').replace(/</g, '&lt;').replace(/\[/g, '&#91;').replace(/\|/g, '\\|')} |`), ''].join('\n');
}
