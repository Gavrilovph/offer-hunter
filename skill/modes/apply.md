# Prepare an application

Makes a resume PDF, a letter and answers for one vacancy. Nothing is sent: the user sends everything.

```bash
M="$HOME/.claude/skills/job-search-os/scripts/materials.js"; D="$HOME/job-search-data"
node "$M" "$D" context <vacancy_id>
node "$M" "$D" build <<'JSON'
…
JSON
```

Take `vacancy_id` from the report or `vacancies.jsonl`. A vacancy that is not saved yet goes through `modes/search.md` first. If the user has already applied, the program refuses: tell them and stop.

## 1. Read and decide

`context` returns the vacancy, the confirmed facts, what must not be claimed and `gaps`: requirements that the facts do not cover.

- Read the whole vacancy. `gaps` covers only the assessed skills, so add the requirements it misses, such as a duty the user has never done or a skill used only in personal projects.
- If key requirements are missing, say so before writing and let the user decide whether to apply.
- If the vacancy needs something the user may have but the facts do not mention, ask. Save the answer with `modes/onboarding.md`, then start again. Never put an unsaved answer into the plan.
- `company_applications` lists other applications to this company. With `similar: true` ask whether to apply there again, and pass `--similar-approved` to `build` only after the user agrees. Otherwise just mention them.

## 2. Write the plan

The format is `schemas/materials-plan.schema.json`. Employers, titles, dates, skill levels, education and contacts are inserted by the program. You write only these parts, each statement with the IDs of the facts behind it:

| Part | Content |
|---|---|
| `summary` | 2–4 short sentences: who the user is and what matters for this vacancy |
| `skills` | 3–4 groups of skill IDs, the vacancy's skills first |
| `roles` | Bullets per job, the most relevant first. Every confirmed job is printed even without bullets |
| `projects` | Work outside of employment |
| `letter` | 4–5 short paragraphs of sentences. The name is added at the end |
| `answers` | Only for questions the employer asks |

- Write in the language of the vacancy. Both documents use one language.
- Choose and order facts for the vacancy. Reword lightly, and keep limits such as «примерно», «часть», «с командой», «с помощью AI-агентов».
- `{experience}` becomes the confirmed years of work in the profession. Never write years yourself.
- A personal project is never presented as a job.

The letter: a greeting with the company name, the role, one or two achievements closest to the vacancy, a plain sentence about the most important gap if the vacancy is built around it, and an offer to talk. No salary, no list of all skills, no praise of the company, no promises the user has not agreed to. A sentence without `facts` may not say anything about the user.

Leave salary, start date, relocation, legal status and personal data to the user.

## 3. Build and fix

`built: false` lists each rejected statement. Change the wording or cite the right fact. Never add a fact just to pass the check, and never rephrase to hide a claim from it.

| Problem | Meaning |
|---|---|
| `not_confirmed` | The fact does not exist or the user has not confirmed it |
| `number`, `name` | A number, period, technology or company that the cited facts do not contain |
| `strength` | «Руководил», «эксперт», «с нуля» and similar words without a source |
| `another_role` | The achievement belongs to another job |
| `needs_facts` | A statement about the user without facts |
| `basic_skill_without_fact`, `experience_with_basic_skill` | A basic skill is presented as more than it is |
| `never_claim` | The user asked not to claim this |

The program compares numbers, names and strong words. It does not understand meaning: «часть форм на 5 языках» turned into «формы на 5 языках» passes. Reread every statement in `statements` next to its facts and correct what has become stronger.

`edited by hand` means the user changed a file after the last build. Ask before repeating with `--overwrite`.

## 4. Show

Look at every page of the PDF. Then give the user:

1. The resume PDF and the full text of the letter.
2. The statements whose wording differs from the fact, side by side.
3. The gaps, including the ones you added, and how serious they are.
4. Where to send it: the vacancy link or the contact from the vacancy. For hh.ru and Habr Career the user applies with the resume saved on the site, so say what to move up there.

Ask the user to check the wording before sending. When they say they have applied, record it with `modes/track.md`.
