import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { diagnose, initDataDir } from '../scripts/doctor.js';
import { createRun, lockPath } from '../scripts/state.js';

const CLI = fileURLToPath(new URL('../scripts/doctor.js', import.meta.url));
const NOW = new Date('2026-12-10T12:00:00Z');
const newPath = () => join(mkdtempSync(join(tmpdir(), 'jso-doctor-')), 'data');
const ready = () => { const dir = newPath(); initDataDir(dir); return dir; };
const check = (dir, name) => diagnose(dir).checks.find(c => c.name === name);

test('a fresh data directory is private and passes; only the profile is still to do', () => {
  const dir = ready();
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const result = diagnose(dir);
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks.filter(c => c.status !== 'ok').map(c => [c.name, c.status]), [['profile', 'warn']]);
});

test('init is repeatable and keeps existing data', () => {
  const dir = ready();
  writeFileSync(join(dir, 'feedback.jsonl'), '{"id":"fb-1"}\n');
  initDataDir(dir);
  assert.equal(existsSync(join(dir, 'feedback.jsonl')), true);
});

test('a missing data directory fails and nothing is created by the check', () => {
  const dir = newPath();
  assert.equal(check(dir, 'data_dir').status, 'fail');
  assert.equal(diagnose(dir).ok, false);
  assert.equal(existsSync(dir), false);
});

test('a directory readable by other users fails', () => {
  const dir = ready();
  chmodSync(dir, 0o755);
  assert.equal(check(dir, 'data_dir').status, 'fail');
  assert.match(check(dir, 'data_dir').detail, /chmod 700/);
});

test('personal data inside a git working tree fails', () => {
  const dir = ready();
  mkdirSync(join(dir, '..', '.git'));
  assert.equal(check(dir, 'data_dir').status, 'fail');
  assert.match(check(dir, 'data_dir').detail, /git/);
});

test('corrupt history is reported with the file and line', () => {
  const dir = ready();
  writeFileSync(join(dir, 'vacancies.jsonl'), '{"ok":1}\n{broken\n');
  assert.equal(check(dir, 'history').status, 'fail');
  assert.match(check(dir, 'history').detail, /vacancies\.jsonl: line 2/);
});

test('an unfinished run is a warning with the next phase, a broken lock is a failure', () => {
  const dir = ready();
  const { run_id } = createRun(dir, { now: NOW });
  assert.equal(check(dir, 'run').status, 'warn');
  assert.match(check(dir, 'run').detail, new RegExp(`${run_id}.*plan`));
  writeFileSync(lockPath(dir), '{');
  assert.equal(check(dir, 'run').status, 'fail');
});

test('CLI: --init creates the directory, exit 2 when a check fails, exit 1 on an unknown option', () => {
  const dir = newPath();
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  assert.equal(run(dir).status, 2);
  const created = run(dir, '--init');
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).ok, true);
  assert.equal(run(dir, '--fix').status, 1);
});
