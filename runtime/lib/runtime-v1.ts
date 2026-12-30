import type { StatusReporter } from "./status1.ts";
import { cleanupWhenOnline, reconnectingSteps } from "./reconnect-v1.ts";

export function safeRuntime(host: typeof T3) {
  return {
    __proto__: host,
    ...host,
    workflow(name: string, options: any, body: any) {
      const finish = options.onEnd;
      return host.workflow(name, { ...options, resumeAfter: [], ...(finish && { onEnd(this: unknown, payload: any, end: any) {
        return cleanupWhenOnline(() => finish.call(this, payload, end));
      } }) }, body);
    },
    step: reconnectingSteps(host),
    // T3's own agent step knows nothing of usage limits or the switch. Agents start through limitedAgent only.
    agent: undefined,
    // Keep retry presentation local to one serial workflow (or branch).
    tracking: (status: StatusReporter) => ({ step: reconnectingSteps(host, status) }),
  };
}
