# Search on LinkedIn

A separate search in the built-in browser, under the user's own account. Start it only when the user asks for LinkedIn. After an ordinary search you may offer it once.

The account is the user's and LinkedIn restricts automated reading, so the limits below are part of the method:

- **Only open links.** The pages to open are the ones printed by the commands here. Click nothing: the pages have buttons that apply, save, follow, dismiss, message, subscribe to alerts and buy Premium.
- **Vacancies only.** Never open messages, notifications, the profile, contacts or recruiters, and never pass on people named on a page.
- **Pauses.** Wait 8–10 seconds after opening a page, then 6–8 more before the next one. One search a day.
- **Stop** on a CAPTCHA, a security check, a limit message or a login form. Tell the user, keep what has been read and do not try again the same day. The user signs in themselves, in that window. Never enter a login, a password or a code.

`C` is `collectors/run.js` inside this skill, `D` is the data directory.

## 0. Regions

Without `linkedin_regions` in the settings the search covers remote jobs in EMEA, plus every job in Armenia for a user who accepts an office there. Offer to set the regions when that does not match where the user can work.

LinkedIn has no list of region ids, so take each one from the site. Ask the user to sign in, choose the region in the location field of the job search in the built-in browser and tell you when it is done. Then read the address of that tab: `geoId` is the `id`, and the region next to the number of results is the `name`. Never write an id from memory. Save the list as `modes/rules.md` says:

```json
{ "setting": "linkedin_regions", "to": [{ "id": "<geoId>", "name": "<region on the page>", "remote": true }], "basis": "user", "why": "…" }
```

`remote: true` looks only for remote jobs in the region, `false` for every format: use it for the user's own city or country. Two or three regions are enough, every one adds pages to a search that is limited.

## 1. Read the search pages

```bash
node "$C" "$D" linkedin-links
```

It prints the searches and their pages. Open the pages of each search in order and run this script on every one:

```js
const cards = new Map();
for (const e of document.querySelectorAll('[componentkey^="job-card-component-ref-"]')) {
  const id = e.getAttribute('componentkey').split('-').pop();
  const lines = [...e.querySelectorAll('p')].map(p => (p.querySelector('[aria-hidden="true"]') || p).innerText.trim()).filter(t => t && t !== '·');
  if (!cards.has(id)) cards.set(id, { id, lines: lines.slice(0, 7) });
}
const head = document.body.innerText.match(/([\d,+]+) results?\s+([^\n]+)/);
({ total: head?.[1], region: head?.[2].trim(), cards: [...cards.values()] })
```

- Fewer than 25 cards means it was the last page of that search.
- `region` has to be the one printed for the search. LinkedIn may replace it with the last region the user looked at: then open the page once more, and skip the search if the region is still wrong.
- No cards on a page that shows vacancies means LinkedIn has changed the page. Stop and say so, do not improvise another way to read it.

## 2. Pass the cards

```bash
node "$C" "$D" linkedin        # [{ "region": "EMEA", "cards": [...] }, ...] on stdin, one item per page
```

It starts a run, drops unsuitable titles and on-site jobs elsewhere, applies the profile rules and prints `open`: the vacancies worth reading, the most promising first. `applied` lists those LinkedIn marks as already applied to: ask the user whether to record them with `modes/track.md`.

## 3. Read the vacancies

Open only the links from `open` and run this script on each:

```js
const heading = [...document.querySelectorAll('h2')].find(h => h.innerText.trim() === 'About the job');
let section = heading;
while (section && !section.querySelector('[data-testid="expandable-text-box"]')) section = section.parentElement;
const box = section?.querySelector('[data-testid="expandable-text-box"]');
const main = (document.querySelector('main') || document.body).innerText;
const end = main.search(/\n(Use AI to assess|People you can reach|Meet the hiring|About the job)/);
({ id: location.pathname.match(/(\d{6,})/)[1], top: main.slice(0, end < 0 ? 400 : end).slice(0, 600), text: box ? box.innerText.replace(/\s*… more\s*$/, '') : null })
```

The full text is there without pressing «more». Pass `id`, `top` and `text` word for word: the quotes of the assessment are checked against them.

```bash
node "$C" "$D" linkedin-pages        # [{ "id": "…", "top": "…", "text": "…" }, ...] on stdin
```

Pass what has been read even if the reading was cut short. The other vacancies stay in the report as unopened.

## 4. Assess and report

Continue from step 2 of `modes/search.md`. In the answer say that only the first pages of LinkedIn were read and how many vacancies were left unopened.

«Remote» on LinkedIn usually means remote inside the country of the vacancy. When the text does not say who may apply from abroad, name it as the thing to check.
