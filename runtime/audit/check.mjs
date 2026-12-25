// Detect any runtime drift before importing definitions. Includes untracked definitions,
// indirect workers and support scripts that do not mention T3.agent.
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// A runtime-only installation shares its directory with workflows it does not
// own. It verifies exactly these subtrees, which must then be the whole baseline.
export const RUNTIME_SCOPES = ['lib', 'support/worker', 'conversation-watch-support'];
const inScope = path => RUNTIME_SCOPES.some(scope => path.startsWith(scope + '/'));
export const runtimeOnly = expected => Object.keys(expected).length > 0 && Object.keys(expected).every(inScope);

export function inventory(root, scopes = ['']) {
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
  for (const scope of scopes) {
    // Every component of a scope must be a real directory, never a link.
    let at = '';
    for (const part of scope ? scope.split('/') : []) {
      at = join(at, part);
      if (!lstatSync(join(root, at)).isDirectory()) throw Error('Review runtime path ' + at);
    }
    visit(scope);
  }
  return files;
}

export function changed(expected, current) {
  return [...new Set([...Object.keys(expected), ...Object.keys(current)])]
    .filter(path => expected[path] !== current[path]);
}

// Paths that differ from the audit baseline under its own scope.
export function drift(root, mode) {
  const expected = JSON.parse(readFileSync(join(root, 'audit/runtime.json'), 'utf8'));
  const isRuntime = runtimeOnly(expected);
  if (mode === 'runtime' && !isRuntime) throw Error('Audit baseline is not runtime-only');
  if (mode === 'full' && isRuntime) throw Error('Audit baseline narrowed to runtime-only in full installation');
  const scopes = (mode ? mode === 'runtime' : isRuntime) ? RUNTIME_SCOPES : [''];
  return changed(expected, inventory(root, scopes));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  if (process.argv[2] === '--candidate') {
    console.log(JSON.stringify(inventory(root), null, 2));
  } else {
    const delta = drift(root);
    if (delta.length) throw Error('Review polling paths before activation: ' + delta.join(', '));
    console.log('Workflow sources match the audit baseline.');
  }
}
