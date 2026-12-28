import type { PanEvent, ToolItem } from "../types.ts";

export const FLASH_MS = 1200;
export const STREAK_MS = 20 * 60_000;
export const STREAK = 5;

export interface Milestone {
  at: number;
  id: string;
  scope: string;
  count: number;
  flash: "celebrate" | "wince" | null;
}

const WRAPPED = /^(?:\/bin\/)?(?:bash|zsh|sh) -l?c '(?<command>[^']+)'$/u;
const DIRECTORY = /^cd +(?:[\w./@~:+-]+|"[\w./@~:+ -]+"|'[\w./@~:+ -]+') *&& */u;
const STDERR = / +2>&1(?= |$)/gu;
const SIMPLE = /^[\w./:@=+ -]+$/u;
const TEST =
  /^(?:(?:bun|npm|pnpm|yarn)(?: run)? test|(?:cargo|go|dotnet) test|pytest|vitest run|jest|make test)(?: |$)/u;
const BUILD =
  /^(?:(?:bun|npm|pnpm|yarn) run build|(?:bun|cargo|go|dotnet|pnpm|yarn) build|make build|tsc)(?: |$)/u;
const MERGE = /^git merge (?:(?:--ff-only|--no-ff|--no-edit) )*[\w][\w./-]*$/u;
const INFORMATIONAL =
  /(?:^| )(?:--?(?:help|version|dry-run|watch|listTests|collect-only|no-run|if-present)|-[hvVnw])(?: |$|=)/u;

function commandKind(raw: string, output: string) {
  const cmd = raw.replace(WRAPPED, "$<command>").replace(DIRECTORY, "").replace(STDERR, "");
  if (!SIMPLE.test(cmd) || INFORMATIONAL.test(cmd)) {
    return null;
  }
  if (MERGE.test(cmd)) {
    return /already up.to.date/iu.test(output) ? null : "merge";
  }
  if (TEST.test(cmd)) {
    return "test";
  }
  return BUILD.test(cmd) ? "build" : null;
}

function result(item: ToolItem) {
  const { status, exitCode, action, targets } = item;
  if (action !== "run" || status === "running" || !Number.isInteger(exitCode)) {
    return null;
  }
  if ((exitCode === 0) !== (status === "done") || targets.length !== 1) {
    return null;
  }
  return commandKind(targets[0] ?? "", item.output);
}

function flashFor(kind: string, passed: boolean): Milestone["flash"] {
  if (kind === "build") {
    return passed ? null : "wince";
  }
  return passed ? "celebrate" : null;
}

function nextCount(previous: Milestone | null, now: number, passed: boolean) {
  if (!passed) {
    return 0;
  }
  return previous && now - previous.at < STREAK_MS ? previous.count + 1 : 1;
}

type CommandEvent = Extract<PanEvent, { type: "item" }> & { item: ToolItem };

function liveTool(event: PanEvent): event is CommandEvent {
  return event.type === "item" && !event.replayed && event.item.kind === "tool";
}

/** Empty scope is the desktop lake, which watches all live sessions. */
export function milestone(
  previous: Milestone | null,
  event: PanEvent,
  scope: string,
  now: number,
): Milestone | null {
  if (!liveTool(event)) {
    return previous;
  }
  if (scope && scope !== event.sessionId) {
    return previous;
  }
  const id = `${event.sessionId}/${event.item.id}`;
  const kind = result(event.item);
  if (!kind || previous?.id === id) {
    return previous;
  }
  const passed = event.item.exitCode === 0;
  return {
    id,
    scope,
    at: now,
    count: nextCount(previous, now, passed),
    flash: flashFor(kind, passed),
  };
}
