import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { assertValid } from '../scripts/validate.js';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

test('skill references and relative Markdown links resolve in the installation', () => {
  const files = ['SKILL.md'];
  for (const dir of ['modes', 'references'].filter(d => existsSync(new URL(d, root)))) {
    for (const name of readdirSync(new URL(dir, root))) if (name.endsWith('.md')) files.push(dir + '/' + name);
  }
  for (const file of files) {
    const source = read(file);
    const markdown = source.replace(/`{3}[\s\S]*?`{3}|`[^`\n]*`/g, '');
    for (const [, target] of markdown.matchAll(/\]\((?![a-z]+:|#)([^)#\s]+)(?:#[^)]*)?\)/gi)) {
      assert.ok(existsSync(new URL(target, new URL(file, root))), file + ' → ' + target);
    }
    for (const [, target] of source.matchAll(/`((?:references|modes|scripts|config|schemas|templates|tests)\/[\w./-]+\.(?:md|json|js))`/g)) {
      assert.ok(existsSync(new URL(target, root)), file + ' → ' + target);
    }
  }
});

test('the assessment example validates when the input hash is filled in', () => {
  const [, example] = read('references/filters.md').match(/```json\n([\s\S]*?)\n```/);
  const data = JSON.parse(example);
  data.assessments[0].input_hash = 'b'.repeat(64);
  assertValid('assessments', data);
});
