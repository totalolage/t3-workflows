// Run from the workflow checkout. Capture registrations only, never evaluate a workflow body.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { parseArgs } from 'node:util';

const { values } = parseArgs({options: {json: {type:'boolean'}, loaded: {type:'boolean'}}});
const stub = new Proxy(function () { return stub }, {get: (_, k) => k === 'then' ? undefined : stub});
for (const key of ['Effect', 'Schema', 'Option', 'Schedule', 'Duration']) globalThis[key] = stub;
const entries = {};
const registered = new Set();
let current;
const workflowOptions = new Set(['version','payload','returns','resumeAfter','triggers','asks','concurrency','onEnd']);
function workflow(name, options, body) {
  const {version, triggers = [], onEnd} = options;
  for (const key of Object.keys(options)) {
    if (!workflowOptions.has(key)) throw Error('Unsupported workflow option ' + key + ' on ' + name);
  }
  const id = name + '@' + version;
  if (!name || !Number.isInteger(version) || !options.payload || typeof body !== 'function' ||
      !Array.isArray(triggers) || (onEnd !== undefined && typeof onEnd !== 'function') ||
      registered.has(values.loaded ? id : name)) throw Error(id);
  registered.add(values.loaded ? id : name);
  (current.definitions[name] ??= []).push(version);
  if (onEnd !== undefined) (current.cleanup ??= []).push(id);
  if (triggers.length) current.triggers.push(id);
  return {name, version};
}
globalThis.T3 = new Proxy({ workflow, every: stub }, {get: (o,k) => o[k] ?? stub});
function dependencies(file, seen = new Set(), recursive = true) {
  const source = stripTypeScriptTypes(readFileSync(file, 'utf8'));
  for (const [,spec] of source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)["'](\.\.?\/[^"']+|file:[^"']+)["']/g)) {
    const target = spec.startsWith('file:') ? spec : join(dirname(file), spec);
    if (seen.has(target)) continue;
    seen.add(target);
    if (recursive && !target.startsWith('file:') && target.endsWith('.ts')) dependencies(target, seen);
  }
  return seen;
}
// A managed installation also carries immutable sources for open runs.
// The normal inventory is the active release. --loaded verifies both sets.
function entrypoints() {
  const files = readdirSync('.').filter(f => /^[\w.-]+\.ts$/.test(f) && !f.startsWith('.')).sort();
  if (!existsSync('audit/online.json')) return files;
  const { active, draining } = JSON.parse(readFileSync('audit/online.json', 'utf8'));
  const all = [...active, ...draining];
  const flat = all.filter(s => !s.includes('/'));
  if (all.some(s => !/^(?:releases\/[0-9a-f]{64}\/)?[\w.-]+\.ts$/.test(s) || s.includes('..')) ||
      JSON.stringify([...flat, 'online.ts'].sort()) !== JSON.stringify(files)) throw Error('Invalid entrypoints');
  const imports = all.filter(s => s.includes('/')).sort().map(s => 'import "./' + s + '";\n').join('');
  if (readFileSync('online.ts','utf8') !== imports) throw Error('Unexpected online imports');
  return (values.loaded ? all : active).sort();
}
for (const file of entrypoints()) {
  current = entries[file] = {definitions:{}, triggers:[], direct:[...dependencies(file, new Set(), false)].sort(), dependencies:[...dependencies(file)].sort()};
  await import(pathToFileURL(resolve(file)).href);
  if (!Object.keys(current.definitions).length) throw Error('No registrations in ' + file);
}
if (values.json) console.log(JSON.stringify(entries, null, 2));
else {
  console.log('| Source | Current workflows (* has a trigger) | Direct imports |\n|---|---|---|');
  for (const [file, {definitions, triggers, direct}] of Object.entries(entries)) {
    const versions = Object.entries(definitions).map(([name,vs]) => name + ' ' + vs.sort((a,b)=>a-b).map(v=> v + (triggers.includes(name+'@'+v)?'*':'')).join(', '));
    console.log('| [' + file + '](../' + file + ') | ' + versions.join('<br>') + ' | ' + (direct.map(p=>p.replace(/^lib\//,'').replace(/\.ts$/,'')).join(', ') || '—') + ' |');
  }
}
