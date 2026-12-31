// The icons a workflow status carries (lib/status1.ts). They are defined here only, so that every workflow shows the same one for the
// same situation and no reader needs a table of its own. A name is one of the Lucide set, https://lucide.dev/icons.
import type { WaitsFor } from "./status1.ts";

export type StatusIcon = { kind: "lucide"; name: string };
const ICONS: Record<WaitsFor | "working", string> = {
  working: "pickaxe",
  review: "eye",
  approval: "thumbs-up",
  checks: "list-checks",
  "pull-request": "git-pull-request-arrow",
  dependency: "link",
  release: "tag",
  qa: "flask-conical",
  reply: "message-circle",
  meeting: "calendar",
  machine: "cpu",
  other: "hourglass",
};

// `own`: a name the workflow chose itself. One that no Lucide icon can have counts as none. Whether the set has it is not checked.
export const statusIcon = (situation?: WaitsFor | "working", own?: string): StatusIcon | undefined => {
  const name = typeof own === "string" && own.length <= 64 && /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(own) ? own : situation && ICONS[situation];
  return name ? { kind: "lucide", name } : undefined;
};
