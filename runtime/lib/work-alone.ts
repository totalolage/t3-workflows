// Host-only. guardedAgent adds this to every brief before it reserves a permit.
// A subagent has no permit of its own. While it runs it holds every other
// admission on the shared worker.
export const workAlone = "\n\nWork alone. Do not start subagents, reviewer threads, delegated tasks or other agents." +
  " If a skill or instruction asks for one, do that part yourself in this turn.";
