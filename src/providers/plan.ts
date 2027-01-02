import { isJson } from "../shared/config.ts";
import type { PlanStep, TaskChange, ToolItem } from "../types.ts";

const STATUS = new Map<string, PlanStep["status"]>([
  ["pending", "pending"],
  ["in_progress", "running"],
  ["inProgress", "running"],
  ["completed", "done"],
  ["done", "done"],
  ["skipped", "done"],
  ["failed", "failed"],
]);

export function planSteps(entries: unknown): PlanStep[] {
  if (!Array.isArray(entries)) {
    return [];
  }
  const steps: PlanStep[] = [];
  for (const entry of entries.filter(isJson)) {
    const title = entry["content"] ?? entry["step"] ?? entry["title"];
    if (typeof title === "string" && title.trim()) {
      steps.push({ title, status: STATUS.get(String(entry["status"])) ?? "pending" });
    }
  }
  return steps;
}

function isStepsTool(name: string) {
  return (
    name === "update_steps" || name === "Run update_steps" || name === "mcp__pan__update_steps"
  );
}

function taskChange(input: Record<string, unknown>): TaskChange {
  const id = input["taskId"];
  const title = input["subject"];
  const value = input["status"];
  const status = value === "deleted" ? value : STATUS.get(String(value));
  return {
    ...(typeof id === "string" && { id }),
    ...(typeof title === "string" && { title }),
    ...(status && { status }),
  };
}

function planKey(name: string) {
  if (name === "TodoWrite") {
    return "todos";
  }
  if (name === "update_plan") {
    return "plan";
  }
  return isStepsTool(name) ? "steps" : null;
}

/** Keep the plan before the ordinary tool summary clips the input. */
export function planFields(name: string, input: unknown): Pick<ToolItem, "task" | "plan"> {
  if (!isJson(input)) {
    return {};
  }
  const key = planKey(name);
  if (key && Array.isArray(input[key])) {
    return { plan: planSteps(input[key]) };
  }
  if (name === "TaskCreate" || name === "TaskUpdate") {
    return { task: taskChange(input) };
  }
  return {};
}
