// Validate all lesson content (the same checks the server runs at startup).
//
//   node scripts/validate-content.js                 validate only
//   node scripts/validate-content.js --export DIR    also write every lesson's setup and check
//                                                    scripts to DIR as .sh files, so
//                                                    scripts/scan.sh can run ShellCheck on them
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../src/config.js';
import { loadCatalog } from '../src/lessons.js';

const catalog = await loadCatalog(config.contentDir);
const exportAt = process.argv.indexOf('--export');
let files = 0;
if (exportAt !== -1) {
  const dir = path.resolve(process.argv[exportAt + 1] ?? 'lesson-scripts');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const write = async (name, script) => {
    // Scripts run as `bash -c` inside the sandbox; tell ShellCheck that.
    await fs.writeFile(path.join(dir, `${name}.sh`), `#!/bin/bash\n# shellcheck shell=bash\n${script}`);
    files++;
  };
  for (const [id, lesson] of catalog.lessons) {
    if (lesson.setup) await write(`${id}.setup`, lesson.setup);
    for (const [i, step] of lesson.steps.entries()) await write(`${id}.step${i + 1}.check`, step.check.script);
  }
}
console.log(`Content OK: ${catalog.tracks.length} tracks, ${catalog.lessons.size} lessons${files ? `, ${files} scripts exported` : ''}.`);
