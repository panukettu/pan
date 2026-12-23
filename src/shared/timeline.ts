import type { Item, ToolItem, ToolStatus } from "../types.ts";
import { stripTerminalEscapes } from "./ansi.ts";

export interface ToolsGroup {
  kind: "tools";
  id: string;
  tools: ToolItem[];
  failed: number;
  status: ToolStatus;
}

interface More {
  kind: "more";
  id: string;
  hidden: ToolItem[];
  failed: number;
}

export type Step = Item | ToolsGroup | More;

function toolText(tool: ToolItem) {
  const input = `${tool.name} ${tool.summary}`.trimEnd();
  return stripTerminalEscapes(`${input}\n${tool.output}`).trimEnd();
}

export function stepText(step: Step) {
  if ("text" in step) {
    return step.text;
  }
  if (step.kind === "tool") {
    return toolText(step);
  }
  const calls = step.kind === "tools" ? step.tools : step.hidden;
  return calls.map(toolText).join("\n\n");
}

interface StepOptions {
  showTools: boolean;
  open: Set<string>;
  pinned: string | undefined;
}

const RUN_LIMIT = 6;
const EDGE = 2;

function runStatus(run: ToolItem[]): ToolStatus {
  if (run.some((item) => item.status === "running")) {
    return "running";
  }
  return run.some((item) => item.status === "failed") ? "failed" : "done";
}

function foldedRun(run: ToolItem[], open: Set<string>, pinned?: string): Step[] {
  const first = run[EDGE];
  if (run.length <= RUN_LIMIT || !first || open.has(first.id)) {
    return run;
  }
  const middle = run.slice(EDGE, -EDGE);
  if (middle.some((item) => item.id === pinned)) {
    open.add(first.id);
    return run;
  }
  const failed = middle.filter((item) => item.status === "failed").length;
  const more: More = { kind: "more", id: first.id, hidden: middle, failed };
  return [...run.slice(0, EDGE), more, ...run.slice(-EDGE)];
}

function toolSteps(run: ToolItem[], opts: StepOptions): Step[] {
  const [first] = run;
  if (!first) {
    return [];
  }
  if (opts.showTools) {
    return foldedRun(run, opts.open, opts.pinned);
  }
  if (opts.open.has(first.id) || run.some((item) => item.id === opts.pinned)) {
    opts.open.add(first.id);
    return run;
  }
  const failed = run.filter((item) => item.status === "failed").length;
  return [{ kind: "tools", id: first.id, tools: run, failed, status: runStatus(run) }];
}

export function steps(items: Item[], opts: StepOptions) {
  const rows: Step[] = [];
  let run: ToolItem[] = [];
  for (const item of items) {
    if (item.kind === "tool") {
      run.push(item);
    } else if (item.text.trim()) {
      rows.push(...toolSteps(run, opts), item);
      run = [];
    }
  }
  return [...rows, ...toolSteps(run, opts)];
}

export function containsId(step: Step, id: string) {
  if (step.id === id) {
    return true;
  }
  if (step.kind === "tools") {
    return step.tools.some((item) => item.id === id);
  }
  return step.kind === "more" && step.hidden.some((item) => item.id === id);
}
