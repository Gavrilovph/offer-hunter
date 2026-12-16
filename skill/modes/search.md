# Search for vacancies

Start only when the user asks. Searching reads public pages without an account and sends nothing.

`C` is `collectors/run.js`, `A` is `scripts/assess.js` and `P` is `scripts/pipeline.js` inside this skill, `D` is the data directory, `R` is the `run_dir` printed by the collection.

## 0. Applications already sent on hh.ru

The public pages do not show what the user has applied to. Their own list does, and only the user can open it. Refresh it before a new search, in the built-in browser:

1. Open `https://hh.ru/applicant/negotiations`. A login form means the user has to sign in: ask them to do it in that window and wait. Never enter a phone, a password or a code. If they decline, go on without the list and say that old applications may reappear.
2. Read the rows with the script below, then open `?filter=deleted` and `?filter=archived` in the same way, and `&page=1`, `&page=2` while `pages` is greater. Pause for a few seconds between pages. Stop paging when the rows are older than a year.
3. Pass all the rows as one JSON array on stdin to `node "$T" "$D" import`, where `T` is `scripts/applications.js`. It skips what is already recorded and adds new answers. Tell the user about new answers and refusals.

```js
const el = document.querySelector('#HH-Lux-InitialState');
const list = JSON.parse(el.textContent || el.innerHTML).applicantNegotiations;
const cards = [...document.querySelectorAll('[data-qa="negotiations-item"]')];
const text = (i, name) => cards[i]?.querySelector(`[data-qa="negotiations-item-${name}"]`)?.innerText.trim();
({ filter: list.filterInUse, total: list.total, pages: +list.pageCount, rows: list.topicList.map((t, i) => ({ vacancy_id: String(t.vacancyId), status: t.lastState, applied_at: t.creationTime, title: text(i, 'vacancy'), company: text(i, 'company') })) })
```

Read nothing else in the account: no chats, resumes or settings. Click nothing on these pages, they have buttons that withdraw an application or write to an employer. Never collect vacancies while signed in. On a CAPTCHA or a refusal stop and tell the user.

## 1. Collect

```bash
node "$C" "$D" search
```

It takes several minutes because of the pauses between requests: run it in the background and tell the user so. One command does everything up to the assessment and prints the state of every source.

- It continues an interrupted search by itself. `next_phase` says where the run stands: go on from that step.
- `vacancies were already collected today`: ask the user, then repeat with `--new`.
- A source that is `unavailable` or `partial` is a result, not a reason to retry. Never repeat the command to get around a refusal, and never open that site another way. Tell the user which source failed and why.
- LinkedIn is a separate search in the browser: `modes/linkedin.md`. Unlisted sites are not collected: offer to paste the vacancy instead.

## 2. Assess

Read `references/filters.md` once, then repeat until `left` is 0:

```bash
node "$A" "$R" next        # the next vacancies with their full text
node "$A" "$R" save        # a JSON array of assessments on stdin
```

Use `revision` from `next` instead of `input_hash`. `save` keeps only the answers whose quotes are found in the vacancy and returns the others in `problems`: correct those and save them again. Never change a quote to make it pass, cite another one or lower the classification.

A vacancy with a `snippet` instead of `text` was not opened. Assess the title, set `requirements` to `unknown` and say so in `summary`.

## 3. Report

```bash
node "$P" evaluate "$R"
node "$P" report "$R" --report="$D/reports/<run_id>.md"
node "$P" finish "$R"
```

`finish` stores the history. After it the run cannot be changed, so check `unassessed` is 0 before it.

Then show the saved report as `SKILL.md` says in "Showing files", without waiting to be asked.

Answer in Russian, the useful part first:

1. How many vacancies suit the user and how many need their decision. If none suit, say it plainly.
2. The best ones, up to ten: title with a link, company, salary, why it fits and what to check. Name Himalayas as the source of its vacancies and keep its link.
3. What was hidden, grouped by reason, so a wrong rule is noticeable.
4. Sources that were not fully checked, with the reason.

Then ask which vacancies were judged wrongly. Record each answer as feedback. Never present an unopened vacancy as suitable.

## A vacancy from the user

For a pasted text or link to a site that is not collected. The link is required because it identifies the vacancy: ask for it if it is missing, and never guess it.

```bash
node "$C" "$D" paste       # a JSON array on stdin
```

Each item has `url`, `title` and `text` copied from the vacancy without changes, and optionally `company`, `location`, `work_format` (`remote`, `hybrid`, `office`), `salary_min`, `salary_max`, `salary_currency`, `salary_period`, `salary_gross`, `published_at`. Fill only what the vacancy states. Then continue from step 2.
