// Shared checks for t3wf/note records and the source that writes them.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";

// Every note a test captured: an explicit inbox choice, a first line of at most 80 characters, then a blank line.
export function checkNotes(log) {
  for (const { value } of log ?? []) {
    if (value?.schema !== "t3wf/note") continue;
    const [first, second] = String(value.text).split("\n");
    assert.equal(typeof value.inbox, "boolean", value.slug + " has no inbox choice");
    assert.ok(first.trim() && Array.from(first).length <= 80, `first line of ${value.slug} is empty or too long: ${first}`);
    assert.ok(!second?.trim(), `${value.slug} needs a blank line after its first line: ${second}`);
  }
}

// Blank out types, comments, strings, regular expressions and template text. Keeps offsets and the code inside ${ }.
function codeOnly(source) {
  const text = stripTypeScriptTypes(source);
  const out = [...text].length === text.length ? [...text] : text.split("");
  const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " "; };
  const stack = [];
  let last = "";
  const template = (i) => {
    let j = i;
    while (j < text.length && text[j] !== "`" && !(text[j] === "$" && text[j + 1] === "{")) j += text[j] === "\\" ? 2 : 1;
    blank(i, j);
    if (text[j] === "`") { out[j] = '"'; return j + 1; }
    stack.push("template");
    return j + 2;
  };
  for (let i = 0; i < text.length;) {
    const c = text[i];
    const rest = text.slice(i, i + 2);
    if (rest === "//" || rest === "/*") {
      const end = rest === "//" ? text.indexOf("\n", i) : text.indexOf("*/", i) + 2;
      const j = end < i ? text.length : end;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
    } else if (c === "`") {
      out[i] = '"';
      i = template(i + 1);
    } else if (c === "/" && (/[(,=:[!&|?{};+>]/.test(last) || !last || /\b(?:return|yield\*?)\s*$/.test(text.slice(Math.max(0, i - 12), i)))) {
      let j = i + 1;
      for (let set = false; set || text[j] !== "/"; j++) {
        if (text[j] === "\\") j++;
        else if (text[j] === "[") set = true;
        else if (text[j] === "]") set = false;
      }
      blank(i, j + 1);
      out[i] = "0";
      i = j + 1;
    } else {
      if (c === "{") stack.push("block");
      if (c === "}" && stack.pop() === "template") {
        last = '"';
        i = template(i + 1);
        continue;
      }
      i++;
    }
    if (/\S/.test(c)) last = c;
  }
  return out.join("");
}

// The top-level parts between the bracket at `open` and its partner.
function group(code, open) {
  const parts = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < code.length; i++) {
    if ("([{".includes(code[i])) depth++;
    else if (")]}".includes(code[i]) && --depth === 0) {
      parts.push(code.slice(from, i).trim());
      return { parts, end: i + 1 };
    } else if (code[i] === "," && depth === 1) {
      parts.push(code.slice(from, i).trim());
      from = i + 1;
    }
  }
  throw Error("Unbalanced source");
}
const openerOf = (code, close) => {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (")]}".includes(code[i])) depth++;
    else if ("([{".includes(code[i]) && --depth === 0) return i;
  }
  return -1;
};
const NAMED = /(?:const|let)\s+([\w$]+)\s*=\s*(?:Effect\.fn\(\s*)?(?:async\s*)?(?:function\s*\*?\s*)?$/;
const DECLARED = /function\s*\*?\s*([\w$]+)\s*$/;
const line = (code, at) => code.slice(0, at).split("\n").length;

// Functions with an `inbox` parameter pass the choice on, so their callers must state it: name -> argument index.
function wrappersOf(code) {
  const wrappers = new Map();
  const problems = [];
  for (let open = code.indexOf("("); open >= 0; open = code.indexOf("(", open + 1)) {
    const { parts, end } = group(code, open);
    const index = parts.findIndex((part) => /^inbox\b/.test(part));
    const after = code.slice(end).trimStart();
    if (index < 0 || !(after.startsWith("=>") || after.startsWith("{"))) continue;
    if (parts[index] !== "inbox") problems.push(`${line(code, open)}: the inbox parameter has a default`);
    let before = code.slice(0, open);
    const curried = /\)\s*=>\s*$/.exec(before);
    if (curried) before = code.slice(0, openerOf(code, curried.index));
    const name = (NAMED.exec(before) ?? DECLARED.exec(before))?.[1];
    if (!name) problems.push(`${line(code, open)}: a function that takes inbox has no name to check its calls by`);
    else if (!curried) wrappers.set(name, index);
    else for (const alias of code.matchAll(new RegExp(`(?:const|let)\\s+([\\w$]+)\\s*=\\s*${name}\\(`, "g"))) wrappers.set(alias[1], index);
  }
  return { wrappers, problems };
}

const importsOf = (source) => [...source.matchAll(/^import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/gm)].flatMap(([, names, from]) =>
  names.split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type ")).map((n) => {
    const [name, alias = name] = n.split(/\s+as\s+/);
    return { name, alias, file: from.split("/").at(-1) };
  }));

// Every call that writes a note without saying whether it belongs in the inbox. `shared` holds other files' wrappers.
export function omittedInbox(source, shared = new Map()) {
  const code = codeOnly(source);
  const { wrappers, problems } = wrappersOf(code);
  const checks = new Map([...wrappers].map(([name, index]) => [name, { index }]));
  let writes = 0;
  for (const { name, alias, file } of importsOf(source)) {
    if (file === "report1.ts" && name === "note") checks.set(alias, { object: true });
    if (file === "report1.ts" && name === "admissionNote") checks.set(alias, { index: 4 });
    if (shared.get(file)?.has(name)) checks.set(alias, { index: shared.get(file).get(name) });
  }
  for (const [name, { index, object }] of checks) {
    const escaped = name.replaceAll("$", "\\$");
    for (const m of code.matchAll(new RegExp(`(?<![\\w$.])${escaped}\\s*\\(`, "g"))) {
      if (/function\s*\*?\s*$/.test(code.slice(0, m.index))) continue;
      writes++;
      const { parts } = group(code, m.index + m[0].length - 1);
      const choice = !object ? parts[index]
        : parts[0]?.startsWith("{") ? group(parts[0], 0).parts.map((p) => /^inbox\s*(?::([\s\S]*))?$/.exec(p)).filter(Boolean).map((p) => p[1]?.trim() ?? "inbox").at(-1) : undefined;
      if (!choice || /^(?:undefined|null|void 0)$/.test(choice)) problems.push(`${line(code, m.index)}: ${name}(…) omits inbox`);
    }
    // Handed over as a callback, its calls could not be checked. A plain `note` is also a common local value.
    if (name === "note") continue;
    for (const m of code.matchAll(new RegExp(`[(,]\\s*${escaped}\\s*(?=[,)])`, "g")))
      problems.push(`${line(code, m.index)}: ${name} is passed on without an inbox choice`);
  }
  return { problems, writes, wrappers };
}

export function omittedInboxIn(root) {
  const files = readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".ts") && !/(?:^|\/)(?:test|audit|node_modules)\//.test(f));
  const sources = new Map(files.map((f) => [f, readFileSync(join(root, f), "utf8")]));
  const shared = new Map();
  for (const [f, source] of sources) {
    const exported = [...wrappersOf(codeOnly(source)).wrappers].filter(([name]) => new RegExp(`^export (?:const|function\\*?) ${name}\\b`, "m").test(source));
    if (exported.length && !f.endsWith("report1.ts")) shared.set(f.split("/").at(-1), new Map(exported));
  }
  const problems = [];
  let writes = 0;
  for (const [f, source] of sources) {
    if (f.endsWith("lib/report1.ts")) continue;
    if (/["'`]t3wf\/note["'`]/.test(source)) problems.push(`${f}: writes a note record without lib/report1.ts`);
    const found = omittedInbox(source, shared);
    writes += found.writes;
    problems.push(...found.problems.map((p) => `${f}:${p}`));
  }
  return { problems, writes };
}
