# Pipeline contract

`modes/search.md` is the normal way to run all of this: `collectors/run.js` performs every step up to the assessment. Use the steps below to recover a run.

The offline CLI `scripts/pipeline.js` owns identity, hard constraints, final decisions, ranking, run state and rendering. It never opens the network: only `collectors/` does, within the limits of `config/collectors.json`. Never hand-edit the files it generates and never re-implement its rules in a prompt.

`P` is `scripts/pipeline.js` and `U` is `scripts/user-profile.js` inside this skill, `D` is the data directory, `R` is the `run_dir` returned by `init`.

## Phases

| Step | Command | Input | Output |
|---|---|---|---|
| Find an unfinished run | `node $P status $D` | `runs/*/state.json` | `next_phase`, `problems` |
| Open a run | `node $P init $D --tz=<IANA>` | — | `run_dir`, lock |
| Snapshot the profile | `node $U $D snapshot $R` | confirmed profile | `profile.snapshot.json` |
| Plan | `node $P plan $R` | `profile.snapshot.json` | `plan.json`: queries, scan windows, sources |
| Collect | `node $P collect $R` | `parts/<source_id>.json` | `raw_vacancies.json` |
| Queue full texts | `node $P enrich $R` | raw records | `enrichment_queue.json` |
| Apply full texts | `node $P enrich-apply $R <batch.json>` | page results keyed by URL | updated raw records |
| Normalize | `node $P normalize $R` | raw records, `sources_ledger.json` | `normalized_vacancies.json` |
| Group | `node $P dedup $R` | normalized records, history, feedback | `opportunities.json` |
| Assess | Claude through `scripts/assess.js`, see `references/filters.md` | opportunities marked `assessment_required` | `assessments.json` |
| Decide and rank | `node $P evaluate $R` | assessments | `filtered_vacancies.json` |
| Draft (optional) | Claude | results chosen by the user | `apply_results.json` |
| Report | `node $P report $R --report=$D/reports/<run_id>.md` | results, ledger, drafts | `report.md` and its copy |
| Finish | `node $P finish $R` | everything above | history, scan state, journal |

Every input follows its schema in `schemas/`. Write a source file even when it found nothing: an empty array is a result, a missing file is not.

## Sources ledger

`sources_ledger.json` is mandatory before `normalize`. Record every planned source with the status that actually happened: `checked`, `partial`, `unavailable`, `unsupported`, `not_checked` or `not_scheduled`. Give a reason for anything except `checked`, and a cursor for a partial query so the next run continues from it. Without a valid ledger `dedup` stops and names the problem.

## Full texts

Process the queue round by round and save each batch under `parts/tmp/`. A page that cannot be opened is recorded as `error` or `not_found`, and a page left unopened because of a limit or a refusal as `unchecked`. Nothing is skipped silently. A repost stays queued until its original page is checked or the failed lookup is documented.

## Recovery

- Resume at `next_phase` from `status`. Regenerate files listed in `problems` from the first affected phase.
- A changed profile needs a new plan and a new collection. Changed assessments need `evaluate`. A changed draft or ledger needs `report`.
- Do not run `collect` over enriched records without regenerating everything after it.
- An interrupted `finish` is retried with the same run. A finished run is immutable: start a new one.
- A new search on a day that already has a finished run needs the user's confirmation unless they asked for it.

Use `--now=<ISO>` only for tests. Exit codes: 0 success, 1 usage, 2 invalid input, 3 refused by policy, 4 another run holds the lock.

`scripts/doctor.js` checks the environment: 0 when ready, 1 for wrong usage, 2 when a check failed.
