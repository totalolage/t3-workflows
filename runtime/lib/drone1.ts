import type { StatusReporter } from "./status1.ts";
import { safeRuntime } from "./runtime-v1.ts";
// A drone is one mechanical operation with concrete input. It runs on Haiku and
// moves to Luna only when Claude's quota refuses the start or the turn is
// confirmed to have hit a usage limit. Any other failure ends the attempt.
// Briefs must be safe to repeat: read existing state before a write.
type Model = { instanceId: string; model: string; options: Array<{ id: string; value: string }> };

export const DRONE: Model = { instanceId: "claudeAgent", model: "claude-haiku-5-5", options: [{ id: "effort", value: "xhigh" }] };
export const LUNA: Model = { instanceId: "codex", model: "gpt-6-luna", options: [{ id: "reasoningEffort", value: "max" }] };

// Spread into any guarded agent call that runs as a drone.
export const DRONE_RUN = { model: DRONE, fallback: LUNA };

type DroneJob = {
  brief: string; project: string; returns: unknown; title?: string; timeout?: string; quotaRecovery?: boolean; status?: StatusReporter;
};
export function droneAgent(name: string, job: DroneJob) {
  const { status, ...task } = job;
  const runtime = safeRuntime(T3);
  const { agent } = status ? runtime.tracking(status) : runtime;
  return agent.try(name, { ...task, runtimeMode: "auto", ...DRONE_RUN });
}
