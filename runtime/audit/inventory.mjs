// Run from the workflow checkout. Capture registrations only, never evaluate a workflow body.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { parseArgs } from 'node:util';

const { values } = parseArgs({options: {json: {type:'boolean'}}});
const stub = new Proxy(function () { return stub }, {get: (_, k) => k === 'then' ? undefined : stub});
for (const key of ['Effect', 'Schema', 'Option', 'Schedule', 'Duration']) globalThis[key] = stub;
const entries = {};
const registered = new Set();
let current;
function workflow(name, {version, triggers = []}, body) {
  const id = name + '@' + version;
  if (!name || !Number.isInteger(version) || typeof body !== 'function' || registered.has(name)) throw Error(id);
  registered.add(name);
  (current.definitions[name] ??= []).push(version);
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
for (const file of readdirSync('.').filter(f => /^[\w.-]+\.ts$/.test(f) && !f.startsWith('.')).sort()) {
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
