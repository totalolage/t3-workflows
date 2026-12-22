// Run from the workflow checkout. Capture registrations only, never evaluate a workflow body.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { parseArgs } from 'node:util';

const { values } = parseArgs({options: {json: {type:'boolean'}, cleanup: {type:'boolean'}}});
const stub = new Proxy(function () { return stub }, {get: (_, k) => k === 'then' ? undefined : stub});
for (const key of ['Effect', 'Schema', 'Option', 'Schedule', 'Duration']) globalThis[key] = stub;
const entries = {};
const registered = new Set();
const cleanup = {};
let current;
function workflow(name, {version, triggers = [], onEnd}, body) {
  const id = name + '@' + version;
  if (!name || !Number.isInteger(version) || typeof body !== 'function' || registered.has(id)) throw Error(id);
  registered.add(id);
  cleanup[id] = typeof onEnd === "function";
  (current.definitions[name] ??= []).push(version);
  if (triggers.length) current.triggers.push(id);
  return {name, version};
}
globalThis.T3 = new Proxy({ workflow, every: stub }, {get: (o,k) => o[k] ?? stub});
function dependencies(file, seen = new Set()) {
  const source = stripTypeScriptTypes(readFileSync(file, 'utf8'));
  for (const [,spec] of source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)["'](\.\.?\/[^"']+|file:[^"']+)["']/g)) {
    const target = spec.startsWith('file:') ? spec : join(dirname(file), spec);
    if (seen.has(target)) continue;
    seen.add(target);
    if (!target.startsWith('file:') && target.endsWith('.ts')) dependencies(target, seen);
  }
  return seen;
}
for (const file of readdirSync('.').filter(f => /^[\w.-]+\.ts$/.test(f) && !f.startsWith('.')).sort()) {
  current = entries[file] = {definitions:{}, triggers:[], dependencies:[...dependencies(file)].sort()};
  await import(pathToFileURL(resolve(file)).href);
  if (!Object.keys(current.definitions).length) throw Error('No registrations in ' + file);
}
if (values.cleanup) console.log(JSON.stringify(cleanup));
else if (values.json) console.log(JSON.stringify(entries, null, 2));
else {
  console.log('| Source | Registered versions (* has a trigger) | Imported helpers including transitive dependencies |\n|---|---|---|');
  for (const [file, {definitions, triggers, dependencies}] of Object.entries(entries)) {
    const versions = Object.entries(definitions).map(([name,vs]) => name + ' ' + vs.sort((a,b)=>a-b).map(v=> v + (triggers.includes(name+'@'+v)?'*':'')).join(', '));
    console.log('| [' + file + '](../' + file + ') | ' + versions.join('<br>') + ' | ' + (dependencies.map(p=>p.replace(/^lib\//,'').replace(/\.ts$/,'')).join(', ') || '—') + ' |');
  }
}
