# Deduplication specification

Implementation: `scripts/dedup.js` (`dedupVacancies`, `identityKeys`, `similarity`, `historyFromProfile`). Tests: `tests/dedup.test.js`. Runs inside the pipeline after `normalize` (`references/pipeline.md`). Do not re-implement it in prompts or page scripts.

**Goal:** one opportunity per *proven* vacancy identity, all source snapshots kept, nothing silently dropped.

## Identity vs similarity

**Merge only on proven identity** — any shared key joins records into one opportunity (`dedup_confidence: 'confirmed'`):

| Key | Example |
|---|---|
| `src:<source_id>:<source_vacancy_id>` | `src:hh:123` (HH country domains share one namespace), `src:telegram:channel/4521`, `src:threads:<post id>` |
| linked platform vacancy URL | a Telegram/Threads post whose link is `hh.ru/vacancy/123` gets `src:hh:123` |
| verified canonical URL (`canonical_url_verified: true`) | `url:jobs.example.com/x?id=7` |
| ATS requisition id + company | `ats:acme:req-1` |

Two **different ids of the same platform** are never merged, even if a URL or ATS key links them — the attempt is reported in `stats.blocked_merges`. Several Telegram/Threads posts may point to one vacancy and do merge with it.

**Posts and mirrors.** A checked origin URL can connect a mirror to its original. Near-identical Telegram or Threads texts in a seven-day window only flag possible duplicates. Different external job IDs prevent a repost match. The CLI indexes candidate pairs by normalized company or post title and retains all snapshots.

**Similarity never merges**. Same company (Unicode-normalised, legal forms stripped) + same or similar title (trigram ≥ 0.85) marks both opportunities with `possible_duplicates[]` and the signals, unless facts contradict: different location, comparable salaries (same currency and period) differing > 10 %, publication dates > 30 days apart, same platform with different ids and different descriptions. The report shows possible duplicates with «возможный дубль»; the user decides (feedback can confirm or forbid a merge).

## URL normalisation

Only tracking parameters are removed (`utm_*`, `gclid`, `fbclid`, `yclid`, `ref`, `from`, `hhtmFrom`, …). Meaningful query parameters (`?id=7`), fragments and path case are kept.

## Opportunity record

The representative is chosen independently of input order: original before reposts and mirrors → platform over Telegram/Threads → longest description → id. Its fields are copied unchanged. Added fields:

| Field | Meaning |
|---|---|
| `opportunity_id`, `identity_keys[]`, `member_ids[]` | identity of the group |
| `dedup_confidence` | `confirmed` (shared key), `user_confirmed` (feedback), `null` (single record) |
| `snapshots[]` | every source record in full (descriptions, dates, contacts with provenance) |
| `seen_in[]` | short source list for the report (links incl. `tg_message_link`) |
| `published_at_earliest`, `source_posted_at_latest` | derived dates; originals stay in snapshots |
| `conflicts[]` | fields whose values differ between snapshots |
| `possible_duplicates[]` | similarity candidates (never merged) |
| `seen_before`, `seen_before_keys`, `user_state` | history match by identity key |
| `history_possible_matches[]` | similarity with history entries — informational only |

Properties guaranteed by tests: no record lost, input order irrelevant, re-running on the snapshots is idempotent.

## History and user state

Previous visible decisions from vacancies.jsonl are indexed by identity keys. Profile history entries: `{source_id, source_vacancy_id, url?, company?, title?, state}` with `state` ∈ `seen | reviewed | dismissed | applied` (separate from identity). `historyFromProfile()` also reads legacy fields: `applied_ids` (hh) and `{platform}_applied_ids` → `applied`, `manual_reviewed` → `dismissed`, legacy ids like `hh_123` / `123`+`platform`.

What the state does (applied in `evaluate`): `applied` → never listed for a response again; `dismissed` → hidden only on an identity match; `seen`/`reviewed` → shown with 👁. A similarity-only history match never hides anything.

Applications come from `applications.jsonl` (`scripts/applications.js`). Any status except `prepared` gives the state `applied`; materials the user gave up on give `dismissed`. `company_applications[]` lists other applications to the same company: a similar role sends the vacancy to review with `applied-similar-role`, another role is only mentioned in the report. Two roles are similar when both titles name the profession from the profile, or when the titles nearly match.

## Limitations

- Company aliases (Яндекс / Yandex) are not unified; such pairs are not flagged.
- Similar descriptions can flag related social posts or reinforce a same-platform candidate pair. Only verified identifiers, origins or explicit feedback can merge them.
