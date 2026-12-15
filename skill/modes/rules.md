# Change the search rules

The rules are the user's search settings: excluded roles, technologies, companies, duties, salary, formats, the weights of the score and the rest of `profile/search.json`. They change only after the user agrees. Every change is logged and can be undone.

```bash
W="$HOME/.claude/skills/job-search-os/scripts/rules.js"; D="$HOME/job-search-data"
node "$W" "$D" review            # the user's decisions and the replies, with the verdict of the current rules
node "$W" "$D" propose           # one proposal as JSON on stdin; saves it and prints its effect
node "$W" "$D" accept rule-N     # or: decline rule-N, preview rule-N, undo rule-N
node "$W" "$D" log
```

## When

- The user asks to change a rule: propose it with `basis: "user"`.
- After recording feedback or finishing a search, when `review` shows 5 or more `unused` decisions: look for a pattern. No pattern is a normal result, do not mention it.
- The user asks what could be improved, or what has been changed.

## Find a pattern

Read the notes in `decisions`, they hold the user's reason. A pattern is at least 5 decisions with the same reason. Then look at `now`:

- `block` with a reason that covers the user's one: the rule exists already. Propose nothing.
- Still shown: find the setting that would have caught them.
- `positive` decisions on vacancies with low scores: compare `factors` and consider a weight.

Replies of employers count only from 10 finished applications, and a refusal rarely names its reason: present such a proposal as a guess.

Never stretch a pattern to reach five cases, and never record feedback the user has not given.

## Propose

One setting per proposal:

```json
{ "setting": "role_exclusions", "add": ["верстальщик"], "basis": "feedback", "refs": ["fb-3", "fb-5", "fb-8", "fb-9", "fb-11"], "why": "Пять раз скрыта вёрстка без Vue" }
```

- Lists take `add` and `remove`, everything else takes `to`. Add the spellings the vacancies use, in Russian and in English.
- `basis` is `user`, `feedback` (with at least 5 `refs`) or `replies` (with at least 10 `refs`). For `user` put the user's words into `why`.
- `the user declined this` means the proposal needs new cases. Do not rephrase it to get around that.

Tell the user in plain words: what changes from what to what, why, and the effect on the vacancies of the last 30 days.

- `hidden` and `returned` are the vacancies that would disappear or come back. Name a few with links, and read the `hidden` ones yourself: if a suitable vacancy is among them, the rule is too broad, so say it first.
- `changed` are the ones that move between suitable and needing a check. `reranked` are the ones with another place, score or readiness, as `[before, after]`. Scores can change while the order stays: say so.
- `examples` are the vacancies behind the proposal. If they are not affected, the rule does not solve the problem: decline it and look for another one.
- `effect: "partly"`: vacancies have to be read again with the new rule, the numbers are only a lower bound. `next_search`: the rule decides what is collected and will show only in the next search. Say so.

Ask about each proposal separately and wait for the answer. `accept` only after a clear yes to this very change. If the user has asked for exactly this change themselves, that is the yes: apply it and report the effect, unless it hides vacancies they have not expected. A refusal is recorded with `decline`.

A change works from the next search. A search that has already started keeps its rules.

## Undo

Take the ID from `log` and run `undo`. Later changes of other items in the same list stay. When the setting itself was changed again later, the command refuses: show the later change and ask which one to undo.

## What the rules cannot change

Confirmed facts, the ban on sending, the protection from repeated applications and the limits of the sources are not settings. Feedback never changes them.
