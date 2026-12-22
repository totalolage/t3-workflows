// Use inside a workflow step. Let the command report completion or failure itself.
// Retain the output cap, disable interactive GitHub prompts and avoid a wall-clock kill timer.
import { execFile } from "node:child_process";

const execute = (cmd: string, args: string[], opts: { env?: Record<string, string>; timeout?: number }) =>
  Effect.tryPromise({
    try: () =>
      new Promise<string>((resolve, reject) => {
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
              const shown = [cmd.split("/").pop(), ...args].join(" ").slice(0, 300);
              reject(new Error(`${shown} failed: ${String(stderr || err.message).trim().slice(-800)}`));
            } else resolve(String(stdout));
          },
        );
      }),
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });

export const operationExec = (cmd: string, args: string[]) => execute(cmd, args, {});

// Bound daemon requests so connector recovery can run when the daemon is unreachable.
export const connectorExec = (cmd: string, args: string[], home: string | null) =>
  execute(cmd, args, { timeout: 120_000, ...(home ? { env: { EXANGELOS_HOME: home } } : {}) });
