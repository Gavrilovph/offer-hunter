// Exit the child at the filesystem boundary, without executing finally blocks.
import fs from 'node:fs';
import { basename } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { runPipeline } from '../../scripts/pipeline.js';

const [dir, stop] = process.argv.slice(2);
for (const method of ['renameSync', 'unlinkSync', 'rmSync']) {
  const original = fs[method];
  fs[method] = (...args) => {
    const result = original(...args);
    const path = args.at(method === 'renameSync' ? 1 : 0);
    let name = basename(path);
    if (name === 'state.json') {
      const state = JSON.parse(fs.readFileSync(path, 'utf8'));
      name = state.pruned ? 'pruned' : state.phases.finish.status;
    }
    if (name === stop) process.exit(92);
    return result;
  };
}
syncBuiltinESMExports();
runPipeline('finish', dir, { now: new Date('2026-12-10T13:00Z') });
