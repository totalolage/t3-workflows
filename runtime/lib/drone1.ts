import type { StatusReporter } from "./status1.ts";
import { safeRuntime } from "./runtime-v1.ts";
// A drone is one mechanical operation with concrete input. Provider failure
// ends the attempt. A later model choice always needs a new, distinct decision.
type Model = { instanceId: string; model: string; options: Array<{ id: string; value: string }> };

export const DRONE: Model = { instanceId: "claudeAgent", model: "claude-haiku-5-5", options: [{ id: "effort", value: "xhigh" }] };
export const LUNA: Model = { instanceId: "codex", model: "gpt-6-luna", options: [{ id: "reasoningEffort", value: "max" }] };

type DroneJob = {
  brief: string; project: string; returns: unknown; title?: string; timeout?: string; status?: StatusReporter;
};
export function droneAgent(name: string, job: DroneJob, model: Model = DRONE) {
  const { status, ...task } = job;
  const runtime = safeRuntime(T3);
  const { agent } = status ? runtime.tracking(status) : runtime;
  return agent.try(name, { ...task, runtimeMode: "auto", model });
}
