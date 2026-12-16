# Job Search OS

A personal Claude skill that finds IT vacancies for your profession, explains the fit and helps prepare applications. It never sends anything: the user does.

The profession, skills and filters come from your resume and a short interview. It is used in practice for front-end roles and was tested end to end with a fictional data analyst, except LinkedIn.

| Path | Contents |
|---|---|
| `skill/` | The skill: instructions, offline core, schemas, tests |
| `~/job-search-data` | Personal data. Never stored in this repository |

`research/` and `reference/` hold third-party clones and the previous skill. They are ignored by git.

## Setup

Requires Node.js 20 or newer. There are no dependencies to install.

```bash
ln -s "$PWD/skill" ~/.claude/skills/job-search-os
node skill/scripts/doctor.js --init
```

## Usage

What to write in the chat for each task: [USAGE.md](USAGE.md) (Russian).

## Checks

```bash
cd skill && npm test
```

The skill is MIT licensed, see [LICENSE](LICENSE).
