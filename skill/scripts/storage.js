import { readFileSync, writeFileSync, renameSync, existsSync, appendFileSync, mkdirSync, unlinkSync, mkdtempSync, readdirSync, rmdirSync, linkSync, openSync, readSync, closeSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { createHash } from 'node:crypto';

// Write to a temp file in the same directory, then rename: readers never see a half-written file.
export function atomicWrite(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

// Files of the data directory that live longer than one run.
export const STORE = Object.freeze({ vacancies: 'vacancies.jsonl', applications: 'applications.jsonl', feedback: 'feedback.jsonl', rules: 'rules.jsonl', journal: 'run-journal.md' });

export const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
export const writeJson = (path, data) => atomicWrite(path, JSON.stringify(data, null, 2) + '\n');
export const sha256 = text => createHash('sha256').update(text).digest('hex');

// Keep the synchronous CLI bounded by a chunk and the longest JSONL entry.
// Decode across UTF-8 boundaries and reject corrupt files before replacing them.
export function readJsonl(path, visit) {
  const records = [], errors = [];
  if (!existsSync(path)) return { records, errors };
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let rest = '', number = 0;
  function consume(line) {
    number++;
    if (!line.trim()) return;
    let record;
    try {
      record = JSON.parse(line);
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('expected a JSON object');
    } catch (e) { errors.push({ line: number, error: e.message }); return; }
    if (visit) visit(record, line);
    else records.push(record);
  }
  const fd = openSync(path, 'r');
  try {
    let size;
    while ((size = readSync(fd, buffer))) {
      const lines = (rest + decoder.decode(buffer.subarray(0, size), { stream: true })).split('\n');
      rest = lines.pop();
      for (const line of lines) consume(line);
    }
    consume(rest + decoder.decode());
  } finally { closeSync(fd); }
  return { records, errors };
}

export function appendJsonl(path, records) {
  if (!records.length) return 0;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return records.length;
}

// Replaces one run's records (keeps the rest in order). A file with corrupt lines is never rewritten.
export function replaceRunRecords(path, runId, records) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  let chunk = '';
  const write = line => {
    chunk += line + '\n';
    if (chunk.length >= 65536) { appendFileSync(tmp, chunk); chunk = ''; }
  };
  writeFileSync(tmp, '');
  try {
    const { errors } = readJsonl(path, (r, line) => { if (r.run_id !== runId) write(line); });
    if (errors.length) throw new Error(`${path}: corrupt lines ${errors.map(e => e.line).join(', ')}, not rewriting`);
    for (const record of records) write(JSON.stringify(record));
    if (chunk) appendFileSync(tmp, chunk);
    renameSync(tmp, path);
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw e;
  }
  return records.length;
}

export class LockError extends Error {
  constructor(message, holder) { super(message); this.name = 'LockError'; this.holder = holder; }
}

// Serialize lock handover with shared history writes. Rename publishes a
// nonempty directory atomically. A crashed process leaves its unique marker,
// so competing recoveries cannot unlink the replacement owner's marker.
export function withRunGuard(path, fn) {
  mkdirSync(dirname(path), { recursive: true });
  const guard = path + '.busy';
  const tmp = mkdtempSync(guard + '-');
  const token = process.pid + '-' + basename(tmp);
  writeFileSync(join(tmp, token), '');
  let dir = tmp;
  try {
    if (existsSync(guard)) {
      const [owner] = readdirSync(guard);
      if (owner) {
        try { process.kill(Number(owner.split('-')[0]), 0); }
        catch (e) {
          if (e.code === 'ESRCH') unlinkSync(join(guard, owner));
          else if (e.code !== 'EPERM') throw e;
        }
      }
    }
    renameSync(tmp, guard);
    dir = guard;
    return fn();
  } catch (e) {
    if (dir === tmp && ['EEXIST', 'ENOTEMPTY', 'ENOENT'].includes(e.code)) throw new LockError('another command is updating this workspace');
    throw e;
  } finally {
    unlinkSync(join(dir, token));
    try { rmdirSync(dir); } catch (e) {
      if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(e.code)) throw e;
    }
  }
}

// Publish a complete file exclusively, even when another process is reading it.
export function acquireLock(path, owner, { now = new Date(), staleMs }) {
  mkdirSync(dirname(path), { recursive: true });
  const body = JSON.stringify({ ...owner, pid: process.pid, acquired_at: now.toISOString() });
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, body);
  try {
    linkSync(tmp, path);
    return { acquired: true, took_over: null };
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  } finally { unlinkSync(tmp); }
  const holder = readJson(path);
  if (!Number.isFinite(Date.parse(holder.acquired_at)) || now - new Date(holder.acquired_at) < staleMs) throw new LockError(`another run holds the lock: ${holder.run_id} since ${holder.acquired_at}`, holder);
  atomicWrite(path, body);
  return { acquired: true, took_over: holder };
}

export function releaseLock(path, runId) {
  if (!existsSync(path)) return false;
  if (readJson(path).run_id !== runId) return false;
  unlinkSync(path);
  return true;
}
