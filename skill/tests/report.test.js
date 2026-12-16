import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPipeline, FILES } from '../scripts/pipeline.js';
import { byFit, generateReport, buildReportModel, renderReport, checkReport, SECTIONS, labelOf, ReportError } from '../scripts/report.js';
import { normalizeProfile } from '../scripts/profile.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/run/', import.meta.url));
const NOW = new Date('2026-12-10T12:00:00Z');

function evaluated() {
  const dir = mkdtempSync(join(tmpdir(), 'jss-report-'));
  cpSync(FIXTURE, dir, { recursive: true });
  runPipeline('all', dir, { now: NOW });
  const read = n => JSON.parse(readFileSync(join(dir, n), 'utf8'));
  return {
    dir,
    inputs: { filtered: read(FILES.filtered), ledger: read(FILES.ledger), applyResults: read(FILES.applyResults), profile: normalizeProfile(read(FILES.profile)).profile, now: NOW },
  };
}

test('locked 8 sections in order, Stage 1 sends = 0', () => {
  const { markdown } = generateReport(evaluated().inputs);
  assert.deepEqual([...markdown.matchAll(/^## (.+?)(?: \[\d+\])?$/gm)].map(m => m[1]), SECTIONS);
  assert.match(markdown, /^## Авто-отклики \[0\]\nНет вакансий$/m);
  assert.match(markdown, /^## TG-сообщения отправлены \[0\]\nНет вакансий$/m);
  assert.match(markdown, /^0 авто-откликов, 0 TG-сообщений, 3 вакансии ждут вашего решения$/m, 'the same number as in the table below');
  assert.match(markdown, /^Найдено: 8 · подходят: 2 · на проверку: 1 · скрыто: 5\. Ничего не отправлено\.$/m);
});

test('manual list order: pass before review, then ready before needs_info, then higher fit', () => {
  const { inputs } = evaluated();
  const passes = inputs.filtered.results.filter(r => r.evaluation.decision === 'pass');
  assert.equal(passes.length, 2);
  passes[0].ranking = { ...passes[0].ranking, readiness: 'needs_info', fit_score: 99 };
  passes[1].ranking = { ...passes[1].ranking, readiness: 'ready', fit_score: 60 };
  const ids = buildReportModel(inputs).manual.map(r => r.opportunity_id);
  assert.deepEqual(ids.slice(0, 2), [passes[1].opportunity_id, passes[0].opportunity_id]);
  assert.equal(inputs.filtered.results.find(r => r.opportunity_id === ids[2]).evaluation.decision, 'needs_review');
});

test('a vacancy that was not opened stands below the ones that were read', () => {
  const { inputs } = evaluated();
  const visible = inputs.filtered.results.filter(r => r.evaluation.decision !== 'block');
  for (const r of visible) { r.evaluation.decision = 'needs_review'; r.ranking = { ...r.ranking, readiness: 'needs_review', fit_score: 50 }; }
  visible[0].ranking.fit_score = 100;
  visible[0].evaluation.review_reasons = ['description-missing'];
  assert.equal([...visible].sort(byFit).at(-1), visible[0]);
});

test('every opportunity is accounted for exactly once', () => {
  const { stats } = generateReport(evaluated().inputs);
  assert.equal(stats.manual + stats.new_platform_results + stats.blocked_shown + stats.blocked_hidden, 8);
  assert.deepEqual(stats, { manual: 3, new_platform_results: 0, blocked_shown: 3, blocked_hidden: 2, sent: 0 });
});

test('manual rows: links without tracking, TG message link, review reason, letter anchor', () => {
  const { markdown } = generateReport(evaluated().inputs);
  assert.match(markdown, /\[Системный аналитик\]\(https:\/\/hh\.ru\/vacancy\/1001\)/);
  assert.doesNotMatch(markdown, /utm_source/);
  assert.match(markdown, /https:\/\/t\.me\/fintech_hr\/42/);
  assert.match(markdown, /⚠️ проверить: смежная роль/);
  assert.match(markdown, /\[письмо ↓1\]\(#letter-1\)/);
});

test('manual rows do not repeat the vacancy link; no route -> «через страницу вакансии»', () => {
  const { markdown } = generateReport(evaluated().inputs);
  assert.doesNotMatch(markdown, /открыть вакансию/);
  const row = markdown.split('\n').find(l => l.includes('hh.ru/vacancy/1001'));
  assert.equal((row.match(/hh\.ru\/vacancy\/1001/g) || []).length, 1);
  const { inputs } = evaluated();
  inputs.filtered.results.find(r => r.evaluation.decision === 'pass').contacts = [{ type: 'telegram', value: '@hr_bot', source_url: 'https://example.org/job' }];
  assert.match(generateReport(inputs).markdown, /контакт: @hr_bot · \[письмо/);
});

test('«Черновики писем»: one entry per draft with anchor, title link and quoted text', () => {
  const { markdown } = generateReport(evaluated().inputs);
  const section = markdown.split('## Черновики писем [2]\n')[1].split('\n## ')[0];
  assert.match(section, /^<a id="letter-1"><\/a>\n### 1\. .+ — \[Системный аналитик\]\(https:\/\/hh\.ru\/vacancy\/1001\)\n\nЗдравствуйте! \.\.\./);
  assert.match(section, /<a id="letter-2"><\/a>\n### 2\. .+\n\nHello, team!\nI am a product analyst\./);
  assert.doesNotMatch(section, /^> /m);
});

test('a search report does not need cover letter drafts', () => {
  const { inputs } = evaluated();
  inputs.applyResults = [];
  const { markdown } = generateReport(inputs);
  assert.match(markdown, /## Черновики писем \[0\]\nНет черновиков/);
  assert.doesNotMatch(markdown, /#letter-/);
});

test('self-check: a letter link without its anchor is reported', () => {
  const { inputs } = evaluated();
  const m = buildReportModel(inputs);
  const md = renderReport(m).replace('<a id="letter-2"></a>', '');
  assert.ok(checkReport(md, m).some(p => p.includes('letter anchor without target: #letter-2')));
});

test('seen-before opportunity is shown with 👁, not hidden', () => {
  const { inputs } = evaluated();
  const r = inputs.filtered.results.find(x => x.opportunity_id === 'src:threads:C1abcXYZ');
  r.seen_before = true;
  const { markdown } = generateReport(inputs);
  assert.match(markdown, /Product analyst.*👁 уже встречалась/);
});

test('hidden block reasons are counted, not listed', () => {
  const { markdown } = generateReport(evaluated().inputs);
  assert.match(markdown, /Не показаны: только РФ — 1, уже откликались — 1\./);
  assert.doesNotMatch(markdown, /vacancy\/1004|vacancy\/1005/);
});

test('sources ledger and manual actions are rendered', () => {
  const { markdown } = generateReport(evaluated().inputs);
  assert.match(markdown, /- \[LinkedIn\]\(https:\/\/www\.linkedin\.com\/jobs\) — не проверен \(нет открытых вкладок\)/);
  assert.match(markdown, /1\. \[Открыть вакансии LinkedIn в Chrome\]/);
  assert.match(markdown, /\| GeekJob \| \[https:\/\/geekjob\.ru\]\(https:\/\/geekjob\.ru\) \| 0 \| нет \|/);
});

test('vacancies from a new platform go to «Новые платформы — результаты поиска»', () => {
  const { inputs } = evaluated();
  inputs.ledger.sources.find(s => s.source_id === 'threads').new_platform = true;
  const { markdown, stats } = generateReport(inputs);
  assert.equal(stats.new_platform_results, 1);
  const section = markdown.split('## Новые платформы — результаты поиска')[1].split('## ')[0];
  assert.match(section, /Product analyst/);
});

test('handoff validation: apply_results claiming a send is rejected', () => {
  const { inputs } = evaluated();
  inputs.applyResults[0].cover_letter_sent = true;
  assert.throws(() => generateReport(inputs), /apply-results/);
});

test('handoff validation: unknown opportunity in apply_results is rejected', () => {
  const { inputs } = evaluated();
  inputs.applyResults[0].opportunity_id = 'src:hh:9999';
  assert.throws(() => generateReport(inputs), /unknown opportunity_id/);
});

test('handoff validation: filtered with a non-search_only policy is rejected', () => {
  const { inputs } = evaluated();
  inputs.filtered.policy.execution_mode = 'auto_apply';
  assert.throws(() => generateReport(inputs), /filtered/);
});

test('handoff validation: evaluation without all criteria is rejected', () => {
  const { inputs } = evaluated();
  inputs.filtered.results[0].evaluation.criteria.pop();
  assert.throws(() => generateReport(inputs), /criteria/);
});

test('self-check catches a tampered count and a missing section', () => {
  const { inputs } = evaluated();
  const m = buildReportModel(inputs);
  const md = renderReport(m);
  assert.deepEqual(checkReport(md, m), []);
  assert.ok(checkReport(md.replace('## Требуют ручного отклика [3]', '## Требуют ручного отклика [5]'), m).some(p => p.includes('count mismatch')));
  assert.ok(checkReport(md.replace(/## Что сделать вручную[\s\S]*?(?=## )/, ''), m).some(p => p.includes('sections order')));
  assert.ok(checkReport(md.replace('## Авто-отклики [0]', '## Авто-отклики [1]'), m).some(p => p.includes('Stage 1')));
});

test('empty run: every section still present with «Нет вакансий» / «—»', () => {
  const { inputs } = evaluated();
  inputs.filtered = { ...inputs.filtered, results: [], summary: { total: 0, pass: 0, needs_review: 0, block: 0 } };
  inputs.applyResults = [];
  inputs.ledger = { schema_version: 1, sources: [] };
  const { markdown } = generateReport(inputs);
  assert.equal((markdown.match(/^Нет вакансий$/gm) || []).length, 5);
  assert.match(markdown, /## Что сделать вручную\n—/);
});

test('CLI report command writes run_dir/report.md and --report copy', () => {
  const { dir } = evaluated();
  const out = join(dir, 'reports', '2026-12-10.md');
  const res = runPipeline('report', dir, { now: NOW, reportPath: out });
  assert.equal(res.report.path, out);
  assert.equal(readFileSync(out, 'utf8'), readFileSync(join(dir, FILES.report), 'utf8'));
});

test('report step fails without sources_ledger.json', () => {
  const { dir } = evaluated();
  writeFileSync(join(dir, FILES.ledger), JSON.stringify({ schema_version: 1, sources: [{ source_id: 'hh', name: 'hh.ru', status: 'done' }] }));
  assert.throws(() => runPipeline('report', dir, { now: NOW }), /sources-ledger/);
});

test('reason labels', () => {
  assert.equal(labelOf('blocker-tech:SAP'), 'технология в требованиях: SAP');
  assert.equal(labelOf('RU-only'), 'только РФ');
  assert.equal(labelOf('some-new-code'), 'some-new-code');
});

test('ReportError lists problems', () => {
  assert.match(new ReportError(['a', 'b']).message, /a; b/);
});

test('an open original does not replace the Telegram permalink', () => {
  const { inputs } = evaluated();
  const post = inputs.filtered.results.find(r => r.source_kind === 'telegram' && r.evaluation.decision === 'needs_review');
  post.origin = { page_status: 'ok', url: 'https://example.org/career/ABC' };
  const line = generateReport(inputs).markdown.split('\n').find(l => l.includes('t.me/fintech_hr/42'));
  assert.match(line, /первоисточник.*example.org\/career\/ABC/);
});

test('hidden status overrides a second visible reason', () => {
  const { inputs } = evaluated();
  const dismissed = inputs.filtered.results.find(r => r.evaluation.blocked_reason === 'already-applied');
  dismissed.evaluation.blocked_reason = 'role-mismatch';
  assert.equal(generateReport(inputs).stats.blocked_hidden, 2);
});

test('stale drafts, duplicate drafts and inconsistent counts fail the handoff', () => {
  const { inputs } = evaluated();
  const a = inputs.applyResults[0];
  assert.throws(() => generateReport({ ...inputs, applyResults: [a, a] }), /duplicate/);
  a.draft_hash = '0'.repeat(64);
  assert.throws(() => generateReport(inputs), /stale draft/);
  inputs.filtered.summary.pass++;
  assert.throws(() => generateReport(inputs), /inconsistent/);
});

test('untrusted fields cannot add Markdown links, HTML or headings', () => {
  const { inputs } = evaluated();
  const r = inputs.filtered.results.find(r => r.evaluation.decision === 'pass');
  r.company = '<img src=x> | [click](https://fake.invalid)';
  r.title = 'Title](https://fake.invalid)';
  inputs.ledger.sources[0].reason = '\n## fake section';
  const { markdown } = generateReport(inputs);
  assert.doesNotMatch(markdown, /<img|\]\(https:\/\/fake|^## fake/m);
  assert.match(markdown, /&lt;img/);
});

test('recent publication does not imply availability of an unchecked page or original', () => {
  const { inputs } = evaluated();
  const review = inputs.filtered.results.find(r => r.evaluation.decision === 'needs_review');
  for (const reason_code of ['origin-not-found', 'page-unavailable', 'page-unchecked']) {
    const freshness = review.evaluation.criteria.find(c => c.criterion === 'freshness');
    Object.assign(freshness, { reason_code, result: 'review', detail: { age_status: 'fresh', age_days: 1 } });
    const row = generateReport(inputs).markdown.split('\n').find(l => l.includes('/fintech_hr/42'));
    assert.ok(row.includes(labelOf(reason_code)));
    assert.doesNotMatch(row, /актуальна/);
  }
});
