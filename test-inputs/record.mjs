import fs from "node:fs";
import workers from "node:worker_threads";
import child from "node:child_process";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const { SUITE_ROOT: root, SUITE_READS: log, NODE_OPTIONS: options } = process.env;
const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_APPEND);
const { writeSync, unlinkSync } = fs, seen = new Set();
function observe(value, listing = false) {
  if (Buffer.isBuffer(value)) value = value.toString();
  if (value instanceof URL && value.protocol === "file:") value = fileURLToPath(value);
  if (typeof value !== "string") return;
  const path = resolve(value);
  if (path !== root && !path.startsWith(root + "/")) return;
  const name = (path.slice(root.length + 1) || ".") + (listing ? "/**" : "");
  record("/" + name);
}
function record(name) {
  if (seen.has(name)) return;
  const data = Buffer.from(name + "\0");
  try {
    if (writeSync(fd, data) !== data.length) throw Error("Incomplete suite read trace");
  } catch (error) {
    unlinkSync(log);
    throw error;
  }
  seen.add(name);
}

registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
        observe(new URL(specifier, context.parentURL));
      }
      throw error;
    }
  },
  load(url, context, next) {
    if (url.startsWith("file:")) observe(fileURLToPath(url));
    return next(url, context);
  },
});
for (const api of [fs, fs.promises]) {
  for (const key of ["readFile", "readdir", "opendir", "open", "createReadStream", "cp", "copyFile",
    "stat", "lstat", "access", "exists", "readlink", "realpath", "glob"]) {
    for (const method of [key, key + "Sync"]) {
      const original = api[method];
      if (!original) continue;
      api[method] = Object.assign(function (path, ...args) {
        if (key === "glob") observe(args[0]?.cwd ?? ".", true);
        else observe(path, ["readdir", "opendir", "cp"].includes(key));
        return Reflect.apply(original, this, [path, ...args]);
      }, original);
      if (original.native) api[method].native = (path, ...args) => {
        observe(path);
        return original.native(path, ...args);
      };
    }
  }
}

workers.Worker = class extends workers.Worker {
  constructor() {
    record("@worker");
    throw Error("Suite read recording does not support worker threads");
  }
};

const preload = "--import=" + import.meta.url;
let sequence = 0;
function finish(id, signal, failed) {
  record((failed ? "@failed " : signal ? "@signal " : "@done ") + id);
}

function forward(launch, method) {
  return function (command, ...args) {
    const list = Array.isArray(args[0]) ? args[0] : [];
    const index = Array.isArray(args[0]) ? 1 : 0;
    const opts = args[index] ?? {};
    const env = opts.env ?? process.env;
    const tool = method === "fork" ? "node" : basename(String(command));
    const python = /^python[.0-9]*$/.test(tool);
    const direct = python || tool === "node";
    if (direct && method !== "fork" && list.length === 1 && ["--version", python ? "-V" : "-v"].includes(list[0])) {
      return Reflect.apply(launch, this, [command, ...args]);
    }
    const isolated = python && (!env.PYTHONPATH || list.some(arg => /^-[IES]$/.test(arg)));
    if (!direct) record(tool === "git" ? "@child git" : "@child native");
    let id;
    if (env.SUITE_READS === log && !isolated) {
      const childEnv = { ...env };
      if (direct) {
        id = process.pid + ":" + ++sequence;
        record("@launch " + id);
        childEnv.SUITE_ID = id;
      }
      if (!python) childEnv.NODE_OPTIONS = env.NODE_OPTIONS === undefined ? preload : env.NODE_OPTIONS + " " + preload;
      if (typeof opts === "function") args.splice(index, 0, {});
      args[index] = { ...args[index], env: childEnv };
    }
    let result;
    try {
      result = Reflect.apply(launch, this, [command, ...args]);
    } catch (error) {
      const failed = !error.pid && error.status == null;
      if (id) finish(id, error.signal, failed);
      else if (direct && !failed) record("@untraced " + tool);
      throw error;
    }
    if (direct) {
      const proc = result?.child ?? result;
      const asynchronous = proc instanceof child.ChildProcess;
      const failed = asynchronous ? !proc.pid : proc?.error && !proc.pid;
      if (!id) {
        if (!failed) record("@untraced " + tool);
      } else if (asynchronous && !failed) {
        proc.once("exit", (_, signal) => finish(id, signal));
      } else {
        finish(id, proc?.signal, failed);
      }
    }
    return result;
  };
}

// The test driver forwards its preload and launch id to the process executing the test.
if (!process.execArgv.includes("--test") || process.execArgv.includes("--test-isolation=none")) {
  if (options === preload) delete process.env.NODE_OPTIONS;
  else if (options?.endsWith(" " + preload)) process.env.NODE_OPTIONS = options.slice(0, -preload.length - 1);
  for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    const launch = child[method];
    child[method] = forward(launch, method);
    if (launch[promisify.custom]) child[method][promisify.custom] = forward(launch[promisify.custom], method);
  }
  syncBuiltinESMExports();
  record(`@ready ${process.env.SUITE_ID ?? "-"} ${process.pid}`);
  delete process.env.SUITE_ID;
}
