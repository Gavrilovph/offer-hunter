// Environment check: is this skill ready to run against the user's data directory? Offline and read-only, except for --init.
import { accessSync, constants, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApplications } from './applications.js';
import { PLATFORMS } from './config.js';
import { policyOf, STORE } from './pipeline.js';
import { lockPath, recover } from './state.js';
import { readJson, readJsonl } from './storage.js';
import { profileStatus } from './user-profile.js';
import { assertValid } from './validate.js';

export const DEFAULT_DATA_DIR = join(homedir(), 'job-search-data');
const MIN_NODE = 20;

const ok = detail => ({ status: 'ok', detail });
const warn = detail => ({ status: 'warn', detail });
const fail = detail => ({ status: 'fail', detail });

function gitRootOf(dir) {
  for (let at = realpathSync(dir); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return at;
    if (at === dirname(at)) return null;
  }
}

function checkDataDir(dir) {
  if (!existsSync(dir)) return fail(`${dir} does not exist; run doctor with --init`);
  const stat = statSync(dir);
  if (!stat.isDirectory()) return fail(`${dir} is not a directory`);
  accessSync(dir, constants.R_OK | constants.W_OK);
  if (stat.mode & 0o077) return fail(`${dir} is open to other users; run chmod 700 on it`);
  const gitRoot = gitRootOf(dir);
  if (gitRoot) return fail(`${dir} is inside the git working tree ${gitRoot}; personal data must stay outside repositories`);
  return ok(dir);
}

function checkHistory(dir) {
  const problems = [STORE.vacancies, STORE.applications, STORE.feedback, STORE.rules].flatMap(file =>
    readJsonl(join(dir, file), () => {}).errors.map(e => `${file}: line ${e.line}`));
  if (problems.length) return fail(problems.join('; '));
  return ok(`${loadApplications(dir).filter(a => a.applied).length} applications`);
}

function checkRun(dir) {
  if (existsSync(lockPath(dir))) readJson(lockPath(dir));
  const { run_id, next_phase, problems } = recover(dir);
  if (!run_id) return ok('no runs yet');
  if (!next_phase) return ok(`last run ${run_id} is finished`);
  return warn([`run ${run_id} is unfinished, next phase: ${next_phase}`, ...problems].join('; '));
}

function checkProfile(dir) {
  const { ready, missing } = profileStatus(dir);
  return ready ? ok('ready for a search') : warn(`not finished: ${missing.join('; ')}`);
}

const CHECKS = {
  node: () => (Number(process.versions.node.split('.')[0]) >= MIN_NODE ? ok : fail)(`${process.versions.node}, required >= ${MIN_NODE}`),
  config: () => { assertValid('platforms', { schema_version: 1, platforms: PLATFORMS }); return ok(`${PLATFORMS.length} platforms`); },
  policy: () => {
    const { execution_mode, external_actions_allowed } = policyOf();
    return external_actions_allowed.length ? fail(`external actions allowed: ${external_actions_allowed.join(', ')}`) : ok(`${execution_mode}, nothing can be sent`);
  },
  data_dir: checkDataDir,
  history: checkHistory,
  run: checkRun,
  profile: checkProfile,
};

// A check that throws is a failed check, so one broken file never hides the other results.
export function diagnose(dataDir) {
  const checks = Object.entries(CHECKS).map(([name, run]) => {
    try { return { name, ...run(dataDir) }; }
    catch (e) { return { name, ...fail(e.message) }; }
  });
  return { ok: checks.every(c => c.status !== 'fail'), data_dir: dataDir, checks };
}

// Creates the directory for the owner only. An existing directory is left as it is.
export function initDataDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const paths = args.filter(a => !a.startsWith('--'));
  if (paths.length > 1 || args.some(a => a.startsWith('--') && a !== '--init')) {
    console.error('usage: node scripts/doctor.js [data_dir] [--init]');
    process.exit(1);
  }
  const dir = paths[0] ? resolve(paths[0]) : DEFAULT_DATA_DIR;
  if (args.includes('--init')) initDataDir(dir);
  const result = diagnose(dir);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 2);
}
