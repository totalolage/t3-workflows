// Detect any runtime drift before importing definitions. Includes untracked definitions,
// indirect workers and support scripts that do not mention T3.agent.
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function inventory(root) {
  const files = {};
  function visit(dir) {
    for (const name of readdirSync(join(root, dir)).sort()) {
      if (['.git', 'test', 'audit', '__pycache__'].includes(name) && (!dir || name === '__pycache__')) continue;
      const path = join(dir, name);
      const full = join(root, path);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw Error('Review symlink ' + path);
      if (stat.isDirectory()) visit(path);
      else if (!path.endsWith('.md')) files[path] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  }
  visit('');
  return files;
}

export function changed(expected, current) {
  return [...new Set([...Object.keys(expected), ...Object.keys(current)])]
    .filter(path => expected[path] !== current[path]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const actual = inventory(fileURLToPath(new URL('../', import.meta.url)));
  if (process.argv[2] === '--candidate') {
    console.log(JSON.stringify(actual, null, 2));
  } else {
    const expected = JSON.parse(readFileSync(new URL('./runtime.json', import.meta.url)));
    const delta = changed(expected, actual);
    if (delta.length) throw Error('Review polling paths before activation: ' + delta.join(', '));
    console.log('Workflow sources match the audit baseline.');
  }
}
