// Shared command execution for steps and cleanup.
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";

// Resolve trusted installation paths, never a command supplied in a payload.
export const EXANGELOS = ["/opt/homebrew/bin/exangelos", homedir() + "/.local/bin/exangelos", "/usr/local/bin/exangelos"]
  .find(path => existsSync(path)) ?? "/opt/homebrew/bin/exangelos";
export const T3_CLI = join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "workflow-safety", "stock-0.1.16", "t3");
// An owner's thread gets a message only through owner-wake-v1.ts or a conversation match, an agent only through limitedAgent.
export function beforeThreadCommand(args: string[]) {
  if (args.some((arg, i) => arg === "thread" && ["send", "start"].includes(args[i + 1])))
    throw Error("Direct workflow thread dispatch is disabled. Use a report, a decision or an agent step.");
}

const execute = (cmd: string, args: string[], opts: { env?: Record<string, string>; timeout?: number }) =>
  Effect.tryPromise({
    try: () =>
      new Promise<string>((resolve, reject) => {
        if (cmd === T3_CLI) beforeThreadCommand(args);
        execFile(
          cmd,
          args,
          {
            ...opts,
            maxBuffer: 64 * 1024 * 1024,
            env: { ...process.env, GH_PROMPT_DISABLED: "1", ...opts.env },
          },
          (err, stdout, stderr) => {
            if (err) {
              // A sleep can outlast execFile's timer. Only its own silent
              // timeout on a read gets the existing opt-in reconnect policy.
              if (cmd === EXANGELOS && ["show", "events", "list"].includes(args[0]) &&
                  (opts.timeout ?? 0) > 0 && err.killed && err.signal === "SIGTERM" && err.code === null &&
                  !stdout.trim() && !stderr.trim()) {
                reject(new Error(`Exangelos ${args[0]} failed: ETIMEDOUT`));
                return;
              }
              const shown = [cmd.split("/").pop(), ...args].join(" ").slice(0, 300);
              reject(new Error(`${shown} failed: ${String(stderr || err.message).trim().slice(-800)}`));
            } else resolve(String(stdout));
          },
        );
      }),
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });

export const exec = (cmd: string, args: string[], timeoutMs = 120_000) =>
  execute(cmd, args, { timeout: timeoutMs });

// Long-running operations report their own completion. Never kill them on a timer.
export const operationExec = (cmd: string, args: string[]) => execute(cmd, args, {});

// Bound daemon requests so connector recovery can run when the daemon is unreachable.
export const connectorExec = (cmd: string, args: string[], home: string | null) =>
  execute(cmd, args, { timeout: 120_000, ...(home ? { env: { EXANGELOS_HOME: home } } : {}) });
