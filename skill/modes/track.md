# Track applications

Records what happened to each application. The user sends everything and tells you about it; nothing is checked or sent by the program.

```bash
T="$HOME/.claude/skills/job-search-os/scripts/applications.js"; D="$HOME/job-search-data"
node "$T" "$D" list
node "$T" "$D" status <status> --application=app-N [--date=YYYY-MM-DD] [--via=…] [--note=…]
node "$T" "$D" undo app-N
```

## Which application

Run `list` first and use `--application`. For an application that is not recorded yet, name the vacancy:

- saved by a search: `--vacancy=<id>`
- found elsewhere: `--company=… --title=… --url=…`. Without a link a repeated application is recognized only by the company and the title, so ask for the link.

If several applications match what the user said, ask which one.

## Statuses

| The user says | Status |
|---|---|
| «Откликнулся», «отправил» | `applied`. Ask how it was sent if that is unclear, and pass `--via`: `hh`, `habr`, `email`, `telegram`, `linkedin`, `site`, `other` |
| «Мне ответили», an invitation without a date | `responded` |
| «Назначили созвон», «прошёл интервью» | `interview`, one line per round with a `--note` |
| «Дали оффер» | `offer` |
| «Отказали» | `rejected`. Add the reason as a `--note` if the employer gave one |
| «Передумал», «отозвал отклик» | `withdrawn` |

`prepared` is recorded by the preparation of materials. Pass `--date` only when the user names a day other than today.

- `applied` keeps a copy of what was sent, including the user's edits. For hh.ru and Habr Career only the letter is copied, because the resume is the one saved on the site.
- `already recorded` on `applied` means the vacancy was already applied to. Tell the user the date and the status. Never work around it.
- `same_company` in the answer lists other applications to this company. Mention them.
- A mistake is cancelled with `undo`, which removes only the latest status.

Confirm in one sentence what was recorded. Do not draw conclusions about the search from a few answers.

## Show the history

Answer from `list`, in plain words: the company, the role, the status and when it happened. Put interviews and offers first, then the ones that wait for an answer with `waiting_days`, then the rest. `date: null` means the day is unknown: do not guess it.

## hh.ru

The user's list on hh.ru updates the statuses by itself: `modes/search.md`, step 0. It adds answers and refusals and never replaces what the user recorded.
