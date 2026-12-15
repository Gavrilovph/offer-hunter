# Freshness specification

Implementation: `scripts/freshness.js` (`assessFreshness`, `assessPendingItem`). Tests: `tests/freshness.test.js`. Defaults: `config/defaults.json`. Do not re-implement this logic in prompts or page scripts — run the pipeline (`references/pipeline.md`).

## Timestamps — one meaning each

| Field | Meaning | Set by | Used for age |
|---|---|---|---|
| `published_at` | the vacancy itself was published (platform listing / API, or an original post) | collector / `normalize.js` | **yes** — authoritative |
| `source_posted_at` | date of a repost (TG/Threads aggregator repost of an older vacancy) | collector (`is_repost: true` + `posted_date`) | lower bound only |
| `updated_at` | employer refresh / bump | collector | **no** (shown as a note) |
| `discovered_at` | when the skill first saw it in this run | `normalize.js` (required, defaults to run time) | **no** |
| `verified_at` | when the page was last fetched and checked | link verification | **no** |

Legacy `posted_date` is mapped by `normalize.js`: to `published_at` on platforms and original posts, to `source_posted_at` on reposts. Dates are stored as UTC ISO-8601; epoch seconds are accepted; unparseable values are recorded in `date_issues[]`.

## Statuses

Two independent results:

| `age_status` | Meaning |
|---|---|
| `fresh` | `published_at` is within the threshold (boundary inclusive: age ≤ threshold days) |
| `stale` | `published_at` older than the threshold, or a repost already older than the threshold |
| `unknown` | no publication evidence (only discovered/verified/updated dates, or only a recent repost date) |
| `invalid` | publication date in the future (tolerance 5 min) or unparseable |

| `availability_status` | Meaning |
|---|---|
| `active` | page checked and reachable |
| `closed` | explicit closure signal from the source (`closed: true` / `status: closed`) |
| `unavailable` | page not reachable now (404/error) — **not** proof of closure or age |
| `unknown` | not checked |

## Thresholds (per source kind)

| Source kind | Profile field | Default |
|---|---|---|
| platforms | `max_vacancy_age_days` | 30 |
| Telegram | `telegram_vacancy_max_age_days` | 30 |
| Threads | `threads_vacancy_max_age_days` | 30 |
| pending invitations / manual items | `pending_item_max_age_days` | 60 (the report shows invitations of the last 2 months) |

## Decision mapping (applied by `evaluate()` in `scripts/filter.js`)

- `stale` → block `freshness-stale`; `closed` → block `freshness-closed`.
- A closed origin of a mirror (`origin.closed_signal: true`) or a closure phrase in a snapshot description (`closedMarker()` in `scripts/text.js`) → block `freshness-closed`. `enrich-apply` also sets `closed` when the fetched page text contains a closure phrase (a short original body is valid when it contains the vacancy).
- A mirror (aggregator card or repost) without an open origin → `needs_review` (`origin-not-found` / `origin-unchecked` / `origin-unavailable`); the card's own availability does not count (see `references/pipeline.md`).
- A fresh cached check supplies its actual verdict. An unchecked page cannot pass without verified availability. A reachable card cannot replace the original.
- `unknown`, `invalid`, `unavailable` → `needs_review` with the reason; never silently dropped, never shown as fresh.

## Pending invitations and manual items

Each item carries `received_date` (or `noted_date`). Missing date → `unknown`, unreadable or future → `invalid`, older than the threshold → `stale`. All three are shown with ⚠️ and a suggestion to verify or remove; the user decides.

```yaml
invitations:
  - id: "117465623"
    platform: hh
    company: Example Co
    received_date: "2026-09-15"
    status: pending
```
