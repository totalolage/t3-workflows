import type { StatusReporter } from "./status1.ts";
import { limitedAgent } from "./agent-limits-v1.ts";
// A drone is one mechanical operation with concrete input. It runs on Haiku and
// moves to Luna only when Claude's quota is too low for the start or the turn hit
// a usage limit. No other failure is started again here. T3 itself starts a turn
// that failed once more, so briefs must be safe to repeat: read existing state
// before a write, and write nothing when it cannot be read.
type Model = { instanceId: string; model: string; options: Array<{ id: string; value: string }> };

export const DRONE: Model = { instanceId: "claudeAgent", model: "claude-haiku-5-5", options: [{ id: "effort", value: "xhigh" }] };
export const LUNA: Model = { instanceId: "codex", model: "gpt-6-luna", options: [{ id: "reasoningEffort", value: "max" }] };

// Spread into any agent step that runs as a drone.
export const DRONE_RUN = { model: DRONE, fallback: LUNA };

type DroneJob = {
  brief: string; project: string; returns: unknown; title?: string; timeout?: string; notAfter?: number; status?: StatusReporter;
};
// `run`: the run that takes the step, as the workflow body gets it.
export function droneAgent(run: { id: string }, name: string, job: DroneJob) {
  const { status, ...task } = job;
  return limitedAgent(T3, run, status).try(name, { ...task, once: true, ...DRONE_RUN });
}
