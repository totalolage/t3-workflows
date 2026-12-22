import type { StatusReporter } from "./status1.ts";
import { cleanupWhenOnline, reconnectingSteps } from "./reconnect-v1.ts";
import { wrapWorkflow } from "./retire-v1.ts";
import { guardedAgent } from "./model-budget-v1.ts";

export function safeRuntime(host: typeof T3) {
  const register = wrapWorkflow((name, options, body) => {
    const finish = options.onEnd;
    return host.workflow(name, finish ? { ...options, onEnd(payload, end) {
      return cleanupWhenOnline(() => finish.call(this, payload, end));
    } } : options, body);
  });
  return {
    __proto__: host,
    ...host,
    workflow: (name: string, options: any, body: any) =>
      register(name, { ...options, resumeAfter: [] }, body),
    step: reconnectingSteps(host),
    agent: guardedAgent(host),
    // Keep retry presentation local to one serial workflow (or branch).
    tracking: (status: StatusReporter) => ({
      step: reconnectingSteps(host, status),
      agent: guardedAgent(host, undefined, status),
    }),
  };
}
