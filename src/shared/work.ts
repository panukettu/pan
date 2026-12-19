import type { ToolAction, ToolItem, ToolStatus } from "../types.ts";

/** Reads and searches explore; other calls group by what they do. */
export type ToolGroup = "explore" | "edit" | "run" | "web" | "delegate" | "other";

export const TOOL_GROUP: Record<ToolAction, ToolGroup> = {
  read: "explore",
  search: "explore",
  edit: "edit",
  run: "run",
  web: "web",
  delegate: "delegate",
  other: "other",
};

/** A group's verb while a call of it runs, and once all are done. */
export const TOOL_VERB: Record<ToolGroup, [string, string]> = {
  explore: ["Exploring", "Explored"],
  edit: ["Editing", "Edited"],
  run: ["Running", "Ran"],
  web: ["Browsing", "Browsed"],
  delegate: ["Delegating", "Delegated"],
  other: ["Calling", "Called"],
};

/** What the calls of an action count: one, many. */
export const TOOL_NOUN: Record<ToolAction, [string, string]> = {
  read: ["file", "files"],
  search: ["search", "searches"],
  edit: ["file", "files"],
  run: ["command", "commands"],
  web: ["page", "pages"],
  delegate: ["task", "tasks"],
  other: ["tool", "tools"],
};

export const TOOL_ACTION_ORDER: ToolAction[] = [
  "read",
  "search",
  "edit",
  "run",
  "web",
  "delegate",
  "other",
];

const CD_PREFIX = /^cd \S+ *(?:&&|;) */u;

/** Files by name, commands without a leading `cd`. */
export function shortTarget(action: ToolAction, value: string) {
  if (action === "read" || action === "edit") {
    return value.split("/").at(-1) || value;
  }
  return action === "run" ? value.replace(CD_PREFIX, "") : value;
}

/** Running while a call runs; once all are done, failed if one failed. */
export function runStatus(run: ToolItem[]): ToolStatus {
  if (run.some((t) => t.status === "running")) {
    return "running";
  }
  return run.some((t) => t.status === "failed") ? "failed" : "done";
}
