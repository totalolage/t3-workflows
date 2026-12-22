import { registry } from "./retirement-registry.ts";

// An old journal can outlive its registration. An enrolled ID is already
// retired, including its cleanup. Never run either part against current code.
type Run = { id: string };
type Options = { onEnd?: (payload: any, end: Run) => any };
type Register = (name: string, options: Options, body: (payload: any, run: Run) => any) => any;

export function wrapWorkflow<Original extends Register>(original: Original): Original {
  function workflow(this: unknown, name: string, options: Options, body: Parameters<Register>[2]) {
    const finish = options.onEnd;
    return original.call(this, name, !finish ? options : {
      ...options,
      onEnd(payload, end) {
        if (registry().has(end.id)) return Effect.succeed(undefined);
        return finish.call(this, payload, end);
      },
    }, function (this: unknown, payload, run) {
      const retired = registry();
      if (run?.id && retired.has(run.id)) return T3.stop("Retired run. Its journal is read-only.");
      if (retired.held) return T3.skip("Retirement has not been verified.");
      return body.call(this, payload, run);
    });
  }
  return workflow as Original;
}
