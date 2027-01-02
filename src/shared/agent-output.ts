import type {
  Item,
  PlanEvent,
  PlanStep,
  SessionInfo,
  SessionState,
  TextItem,
  ToolItem,
} from "../types.ts";
import { stripTerminalEscapes } from "./ansi.ts";
import { isWorkerUpdate } from "./bridge.ts";
import { clip } from "./text.ts";

export interface WorkItem extends PlanStep {
  key: string;
  activity: string;
  worker?: string;
}

const STATES: Record<SessionState, PlanStep["status"]> = {
  starting: "pending",
  running: "running",
  waiting: "running",
  idle: "done",
  closed: "done",
  error: "failed",
};

function line(text: string) {
  return clip(stripTerminalEscapes(text), 100);
}

function inOrder<T>(previous: string[], next: T[], key: (value: T) => string) {
  const ranks = new Map(previous.map((id, i) => [id, i]));
  return next.toSorted(
    (a, b) => (ranks.get(key(a)) ?? previous.length) - (ranks.get(key(b)) ?? previous.length),
  );
}

function keyedPlan(steps: PlanStep[]) {
  const counts = new Map<string, number>();
  return steps.map((step) => {
    const occurrence = counts.get(step.title) ?? 0;
    counts.set(step.title, occurrence + 1);
    return { step, key: `step:${occurrence}:${step.title}` };
  });
}

function orderedPlan(previous: PlanStep[], next: PlanStep[]) {
  const order = keyedPlan(previous).map((row) => row.key);
  return inOrder(order, keyedPlan(next), (row) => row.key).map((row) => row.step);
}

/** Upsert metadata on the existing prompt so a reconnect sees the latest snapshot. */
export function withPlan(items: Item[], next: PlanStep[]) {
  const user = items.findLast((item) => item.kind === "user");
  if (user?.kind !== "user") {
    return null;
  }
  return { ...user, plan: orderedPlan(user.plan ?? [], next) };
}

export function applyPlan(items: Item[], event: PlanEvent) {
  const index = items.findLastIndex((item) => item.id === event.itemId);
  const user = items[index];
  return user?.kind === "user" ? items.with(index, { ...user, plan: event.steps }) : items;
}

function taskNumber(tool: ToolItem) {
  return tool.task?.id ?? /^Task #(?<id>\d+) created/u.exec(tool.output)?.groups?.["id"] ?? tool.id;
}

interface Task extends PlanStep {
  key: string;
}

function changeTask(tasks: Map<string, Task>, tool: ToolItem) {
  const { task } = tool;
  if (!task) {
    return;
  }
  const id = taskNumber(tool);
  const before = tasks.get(id) ?? { key: tool.id, title: "", status: "pending" };
  const title = task.title ?? before.title;
  if (task.status === "deleted") {
    tasks.delete(id);
  } else if (title) {
    tasks.set(id, { key: before.key, title, status: task.status ?? before.status });
  }
}

/** A detached native sub-agent currently running under its host session. */
export function isRunningSubagent(session: SessionInfo) {
  return session.transcriptOnly && session.busyElsewhere;
}

function sessionRow(session: SessionInfo, title: string): WorkItem {
  const subagentRunning = isRunningSubagent(session);
  const status = subagentRunning ? "running" : STATES[session.state];
  const activity = subagentRunning ? "running" : line(session.status || session.state);
  return {
    key: session.id,
    status,
    title: line(title),
    activity: status === "running" ? activity : "",
  };
}

function workerRow(child: SessionInfo): WorkItem {
  const title = `${child.profile} · ${child.name || child.title || child.nativeId}`;
  return { ...sessionRow(child, title), worker: child.id };
}

function stepRow(step: PlanStep, key: string, session: SessionInfo): WorkItem {
  if (step.status !== "running") {
    return { key, title: line(step.title), status: step.status, activity: "" };
  }
  const row = sessionRow(session, step.title);
  return { ...row, key, status: row.status === "done" ? "pending" : row.status };
}

function isCompaction(item: Item | undefined) {
  return item?.kind === "user" && /^\/compact(?:\s|$)/u.test(item.text.trim());
}

function automaticInput(item: TextItem) {
  const { text } = item;
  return (
    isWorkerUpdate(text) ||
    text.startsWith(
      "[pan] Your last response was cut off by a backend error (INVALID_ARGUMENT).",
    ) ||
    (text.startsWith("Opinions from other agents on: ") && text.includes("\n\n## ")) ||
    isCompaction(item)
  );
}

function continuesRequest(item: TextItem) {
  return item.steer || automaticInput(item);
}

function isCountedTool(item: Item | undefined): item is ToolItem {
  return item?.kind === "tool" && (item.status === "failed" || (!item.plan && !item.task));
}

function countTools(items: Item[]) {
  let calls = 0;
  let failed = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item?.kind === "user" && !continuesRequest(item)) {
      break;
    }
    if (isCountedTool(item)) {
      calls += 1;
      failed += item.status === "failed" ? 1 : 0;
    }
  }
  return { calls, failed };
}

function showCounts(rows: WorkItem[], items: Item[], session: SessionInfo) {
  const { calls, failed } = countTools(items);
  if (!rows.length) {
    const count = calls === 1 ? "1 tool call" : `${calls} tool calls`;
    const title = failed ? `${count} · ${failed} failed` : count;
    rows.push(sessionRow(session, calls ? title : session.profile));
    return;
  }
  const row = rows.find((step) => step.status === "running") ?? rows[0];
  if (row && failed) {
    row.activity = [`${failed} failed`, row.activity].filter(Boolean).join(" · ");
  }
}

function nextPlan(item: TextItem, plan: PlanStep[], tasks: Map<string, Task>) {
  if (continuesRequest(item)) {
    return item.plan ?? plan;
  }
  if ([...tasks.values()].every((step) => step.status === "done")) {
    tasks.clear();
  }
  return item.plan ?? (plan.every((step) => step.status === "done") ? [] : plan);
}

function planRows(items: Item[], session: SessionInfo) {
  let plan: PlanStep[] = [];
  const tasks = new Map<string, Task>();
  for (const item of items) {
    if (item.kind === "user") {
      plan = nextPlan(item, plan, tasks);
    } else if (item.kind === "tool" && item.status !== "failed") {
      plan = item.plan ? orderedPlan(plan, item.plan) : plan;
      changeTask(tasks, item);
    }
  }
  const steps = keyedPlan(plan).map(({ step, key }) => stepRow(step, key, session));
  for (const task of tasks.values()) {
    steps.push(stepRow(task, `task:${task.key}`, session));
  }
  return steps;
}

/** Only session fields used by the task list or its conversation. */
export function workKey(session: SessionInfo, sessions: readonly SessionInfo[]) {
  const values = [
    session.id,
    session.profile,
    session.state,
    session.status,
    session.busyElsewhere ? "1" : "",
  ];
  for (const child of sessions) {
    if (child.parentId === session.id) {
      values.push(
        child.id,
        child.profile,
        child.name || child.title,
        child.state,
        child.status,
        child.busyElsewhere ? "1" : "",
      );
    }
  }
  return values;
}

export function hiddenTaskDelta(item: Item, state: SessionState | undefined) {
  return (
    item.kind === "reasoning" ||
    (item.kind === "assistant" && (state === "running" || state === "starting"))
  );
}

export function workItems(
  items: Item[],
  session: SessionInfo,
  sessions: readonly SessionInfo[],
  order: string[],
) {
  const rows = planRows(items, session);
  showCounts(rows, items, session);
  const children = sessions.filter((s) => s.parentId === session.id).map(workerRow);
  return [...inOrder(order, rows, (row) => row.key), ...inOrder(order, children, (row) => row.key)];
}

export function isHumanMessageOrError(item: Item) {
  return (
    (item.kind === "user" && !automaticInput(item)) ||
    (item.kind === "notice" && item.level === "error")
  );
}

function isReplyPart(item: Item | undefined, waiting: boolean): item is TextItem {
  return item?.kind === "assistant" && (waiting || !item.commentary) && item.text.trim() !== "";
}

function separatesText(item: Item | undefined) {
  return item?.kind === "tool" || item?.kind === "reasoning";
}

/** Only the last stretch of assistant text is a reply. Compaction has no work result. */
function turnReply(items: Item[], start: number, end: number, waiting = false) {
  if (isCompaction(items[start])) {
    return [];
  }
  const reply: Item[] = [];
  for (let i = end - 1; i > start; i -= 1) {
    const item = items[i];
    if (reply.length && (waiting || separatesText(item))) {
      break;
    }
    if (isReplyPart(item, waiting)) {
      reply.push(item);
    }
  }
  return reply;
}

export function hasAgentReply(items: Item[]) {
  const start = items.findLastIndex((item) => item.kind === "user");
  return turnReply(items, start, items.length).length > 0;
}

function* reverseTurns(items: Item[], state: SessionState) {
  const settled = !["running", "starting"].includes(state);
  let end = items.length;
  for (let start = end - 1; start >= -1; start -= 1) {
    const user = items[start];
    if (!user || user.kind === "user") {
      yield {
        start,
        end,
        settled: end < items.length || settled,
        waiting: end === items.length && state === "waiting",
        automatic: user !== undefined && automaticInput(user),
        steer: user?.steer,
      };
      end = start;
    }
  }
}

/** An automatic turn replaces the previous reply only once it has a new final answer. */
export function taskListMessages(items: Item[], session: SessionInfo) {
  const replies = new Set<Item>();
  let answered = false;
  for (const turn of reverseTurns(items, session.state)) {
    const reply: Item[] =
      turn.settled && !answered ? turnReply(items, turn.start, turn.end, turn.waiting) : [];
    for (const part of reply) {
      replies.add(part);
    }
    answered = Boolean(turn.steer) || (turn.automatic && (answered || reply.length > 0));
  }
  return items.filter((item) => isHumanMessageOrError(item) || replies.has(item));
}
