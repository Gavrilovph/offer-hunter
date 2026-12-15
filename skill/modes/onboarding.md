# Set up or change the profile

The profile has three parts: confirmed facts about experience, search settings, and contacts. `scripts/user-profile.js` stores them and decides what is still missing. Nothing about progress lives in the conversation, so any session can continue.

```bash
U="$HOME/.claude/skills/job-search-os/scripts/user-profile.js"; D="$HOME/job-search-data"
node "$U" "$D" status
```

`missing` says what blocks a search, `fact_questions` what is unclear about the experience, `settings.next` what to ask next. Pass JSON through stdin with a quoted heredoc. Never write personal data to temporary files.

## 1. Read the resume

Read only files the user gave. Split them into items and pipe a draft to `import`:

```bash
node "$U" "$D" import <<'JSON'
{
  "sources": [{ "file": "/absolute/path/resume-ru.pdf", "kind": "resume" }, { "file": "/absolute/path/resume-en.pdf", "kind": "resume" }],
  "roles": [{ "ref": "r1", "employer": "Acme", "title": { "ru": "Frontend-разработчик", "en": "Frontend Developer" }, "start": "2024-08", "end": null, "relevant": true }],
  "skills": [{ "name": "Vue 3", "aliases": ["Vue", "Vue.js"], "level": null }],
  "facts": [{ "ref": "f1", "role_ref": "r1", "text": { "ru": "…", "en": "…" }, "skills": ["Vue 3"] }],
  "education": [], "certificates": [], "languages": [], "never_claim": [],
  "questions": [{ "about": ["skill:Vue 3", "fact:f1"], "ask": "…" }]
}
JSON
```

- Copy wording, numbers, dates and titles as written. Do not round, strengthen, translate loosely or fill gaps. Use `null` for a language the resume does not have.
- `level` stays `null` unless the resume or the user states it.
- `aliases` are other spellings of the same skill that vacancies use. A related technology is not an alias.
- `relevant` marks roles in the target profession. The program counts experience from these roles only.
- Add a question for anything ambiguous, contradictory between versions, or likely to be challenged at an interview: an unclear level, how a number was measured, what exactly the user did.
- Language versions of one resume go into one draft: list both files and give each item both texts. Turn a contradiction between them into a question.
- A different resume is a separate draft. Report its `conflicts` and ask which version is right.
- Save contacts with `contacts` and do not open `contacts.json` afterwards.

## 2. Confirm the facts

Imported items are proposals. Until the user confirms them they are invisible to search, scoring and documents.

- Show one group at a time in plain Russian: roles, dates and education, then skills, because a search needs both. Achievements matter for documents and can wait until the search settings are done. Show the actual content, not ids or counts.
- Ask the `fact_questions` about a group together with that group.
- Run `confirm` only with ids the user has seen and agreed to. "Всё верно" covers what was just shown, nothing else.
- Apply a correction with `update <id>`, show the new wording and confirm it after the user agrees. Any edit withdraws an earlier confirmation.
- Use `reject` for something untrue or unwanted. Import things the user tells you as a draft without `sources`.
- Put "never say this about me" into `never_claim`.

## 3. Search settings

Ask `settings.next`, at most two questions per message, in your own simple words. Offer an answer based on confirmed facts when there is one. Save each answer immediately:

```bash
node "$U" "$D" set <<'JSON'
{ "experience_level": "mid" }
JSON
```

- A question is closed when all its `fields` are saved. Use `null` or `[]` when the user has no preference. Do not save a default the user has not seen.
- Follow the `note` of each question. Field types are in `schemas/profile.schema.json`.
- Skills and years of experience are not settings. They come from confirmed facts.
- If the user stops, say what is saved and what remains.

## 4. Finish

When `ready` is true, summarize in a few lines what will be searched, what will be hidden and which gaps in experience may matter. Ask the user to correct it. Unconfirmed facts may remain: name them.

Later changes of facts use the same commands. Search settings are then changed as `modes/rules.md` says, so that the user sees the effect first. A new resume is imported as a new source.
