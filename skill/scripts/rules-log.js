// Log of search settings: job-search-data/rules.jsonl (append-only). Every change keeps the old value, so it can be undone.
import { join } from 'node:path';
import { appendJsonl, readJsonl, STORE } from './storage.js';
import { assertValid } from './validate.js';

export class RuleError extends Error {
  constructor(message) { super(message); this.name = 'RuleError'; }
}

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function loadRules(dataDir) {
  const { records, errors } = readJsonl(join(dataDir, STORE.rules));
  if (errors.length) throw new RuleError(`${STORE.rules}: unreadable lines ${errors.map(e => e.line).join(', ')}`);
  return records.map(r => assertValid('rule-event', r));
}

export function appendRule(dataDir, event, now) {
  const record = { schema_version: 1, id: `rule-${loadRules(dataDir).length + 1}`, at: now.toISOString(), ...event };
  appendJsonl(join(dataDir, STORE.rules), [assertValid('rule-event', record)]);
  return record;
}

// The value after moving a setting from one value to another. Later changes of other items in a list are kept.
export function moveValue({ setting, from, to }, current) {
  if (same(current, from)) return to;
  const lists = [current, from ?? [], to ?? []].every(Array.isArray);
  if (!lists) throw new RuleError(`"${setting}" has been changed since then, look at the later change first`);
  const [before, after] = [from ?? [], to ?? []];
  const result = current.filter(x => after.includes(x) || !before.includes(x));
  // The first item of some lists matters, so an added one goes back to its place, in front of the item that followed it.
  for (const x of after.filter(x => !before.includes(x) && !result.includes(x)).reverse()) {
    const next = after.slice(after.indexOf(x) + 1).find(y => result.includes(y));
    result.splice(next === undefined ? result.length : result.indexOf(next), 0, x);
  }
  return result;
}
