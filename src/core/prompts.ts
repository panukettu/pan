import nodePath from "node:path";

import { renderTranscript, sliceDetached, sliceEnd } from "../shared/text.ts";
import type {
  AskResult,
  ClassifyQuestion,
  InstructionsConfig,
  Item,
  SessionInfo,
  WorktreeMode,
} from "../types.ts";

export interface ContextSource {
  session: SessionInfo;
  items: Item[];
  budget: number;
  /** `git status --short --branch` of the working folder, when it is a git repo */
  git?: string | null;
  /** live workers transferred on an orchestrator handoff */
  workers?: SessionInfo[];
  /** handyman summary of older conversation omitted past `budget` */
  summary?: string | null;
}

const GIT_LINES = 40;
const GIT_CHARS = 4000;

/** Branch and short status of `cwd`, bounded; null when it isn't a git repo or git is unavailable. */
export async function gitSnapshot(cwd: string): Promise<string | null> {
  if (!cwd) {
    return null;
  }
  try {
    const proc = Bun.spawn(
      ["git", "--no-optional-locks", "-C", cwd, "status", "--short", "--branch"],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    const lines = out.trim().split("\n");
    const more = lines.length > GIT_LINES ? `\n… ${lines.length - GIT_LINES} more` : "";
    return code === 0 && out.trim()
      ? `${lines.slice(0, GIT_LINES).join("\n").slice(0, GIT_CHARS)}${more}`
      : null;
  } catch {
    return null;
  }
}

function gitBlock(source: ContextSource) {
  return source.git ? [`<git_status>\n${source.git}\n</git_status>`] : [];
}

function workersBlock(workers: SessionInfo[] | undefined) {
  if (!workers || workers.length === 0) {
    return [];
  }
  const lines = workers.map((w) => `- ${w.id} (${w.profile}, ${w.state}, ${w.cwd})`);
  return [`<active_workers>\n${lines.join("\n")}\n</active_workers>`];
}

function header(source: ContextSource) {
  const { session } = source;
  return `Session: ${session.title} (${session.profile}, ${session.id})\nWorking folder: ${session.cwd}`;
}

export function handoffPrompt(
  inst: InstructionsConfig,
  source: ContextSource,
  targetProfile: string,
  instruction: string,
) {
  return [
    inst.handoff,
    `Previous agent: ${source.session.profile}. You are ${targetProfile}.`,
    header(source),
    ...gitBlock(source),
    ...workersBlock(source.workers),
    "<previous_conversation>",
    renderTranscript(source.items, source.budget, source.summary),
    "</previous_conversation>",
    `Your task now: ${instruction || inst.handoffTask}`,
  ].join("\n\n");
}

/** Asks and consults run with full permissions, so `instructions.ask` is all that keeps them from editing. */
export function askPrompt(inst: InstructionsConfig, text: string) {
  return `${text}\n\n${inst.ask}`;
}

export function consultPrompt(inst: InstructionsConfig, source: ContextSource, question: string) {
  return [
    inst.consult,
    header(source),
    "<their_conversation>",
    renderTranscript(source.items, source.budget),
    "</their_conversation>",
    `Question: ${question || inst.consultQuestion}`,
  ].join("\n\n");
}

export function deliveryMessage(question: string, results: AskResult[]) {
  const answers = results.map((r) => `## ${r.profile}${r.ok ? "" : " (failed)"}\n\n${r.text}`);
  return [`Opinions from other agents on: ${question || "the approach so far"}`, ...answers].join(
    "\n\n",
  );
}

export interface OrchestratePromptSpec {
  task: string;
  maxAgents: number;
  profiles: string[];
  worktree: WorktreeMode;
}

export function orchestratePrompt(inst: InstructionsConfig, spec: OrchestratePromptSpec) {
  return [
    "<orchestrator>",
    inst.orchestrator,
    `Limits: at most ${spec.maxAgents} live worker(s) at once; allowed profiles: ${spec.profiles.join(", ")}.`,
    spec.worktree === "worktree" ? inst.orchestratorWorktree : inst.orchestratorShared,
    "</orchestrator>",
    spec.task,
  ].join("\n\n");
}

export async function withFiles(text: string, files: string[]) {
  if (files.length === 0) {
    return text;
  }
  const bodies = await Promise.all(
    files.map(async (path) => `<file path="${path}">\n${await Bun.file(path).text()}\n</file>`),
  );
  return `${text}\n\n${bodies.join("\n\n")}`;
}

const ORCHESTRATOR_BLOCK = /^<orchestrator>\n[\s\S]*?\n<\/orchestrator>\s*/u;

export function stripOrchestratorItem(item: Item): Item {
  if (item.kind !== "user") {
    return item;
  }
  const text = item.text.replace(ORCHESTRATOR_BLOCK, "");
  return text === item.text ? item : { ...item, text };
}

const CURATE_TRANSCRIPT_CHARS = 4000;

export interface CurateSpec {
  session: SessionInfo;
  items: Item[];
  /** `instructions.curator` */
  instructions: string;
  /** the existing categories the new one must differ from; null asks for no category */
  categories: string[] | null;
}

function categoryAsk(categories: string[]) {
  const ask = `Then, on its own last line, write "category: <name>": a short new category (1-3 words) for this session.`;
  return categories.length > 0
    ? `${ask} Make it unlike ${categories.join(", ")}; it is used only when none of those fits.`
    : ask;
}

export function curatePrompt({ session, items, instructions, categories }: CurateSpec) {
  const meta = [
    `Title: ${session.title || "(none)"}`,
    `Current name: ${session.name ?? "(none)"}`,
    `Folder: ${nodePath.basename(session.cwd) || session.cwd}`,
    `Last message: ${session.lastMessage || "(none)"}`,
  ].join("\n");
  const asked = items.filter((item) => item.kind === "user");
  const tail = renderTranscript(asked, CURATE_TRANSCRIPT_CHARS);
  return [
    instructions,
    ...(categories ? [categoryAsk(categories)] : []),
    meta,
    ...(tail ? [`<user_messages>\n${tail}\n</user_messages>`] : []),
  ].join("\n\n");
}

/** The user's latest messages, newest last, within `budget` characters; a newest one over it keeps its end. */
function latestUserTexts(items: Item[], budget: number) {
  const texts: string[] = [];
  let used = 0;
  const asked = items.flatMap((item) => (item.kind === "user" ? [item.text] : []));
  for (const text of asked.toReversed()) {
    if (used + text.length > budget) {
      texts.push(...(texts.length === 0 ? [text.slice(-budget)] : []));
      break;
    }
    texts.push(text);
    used += text.length;
  }
  return texts.toReversed();
}

/** The choice that leaves a session out of every category. */
export const NO_CATEGORY = "(none)";

/** What the classifier judges a session's category by. */
export function curateState(session: SessionInfo, items: Item[]) {
  return {
    title: session.title,
    name: session.name,
    folder: nodePath.basename(session.cwd) || session.cwd,
    userMessages: latestUserTexts(items, CURATE_TRANSCRIPT_CHARS),
  };
}

/** `instructions.category` as a choice among `categories`, or none of them. */
export function categoryQuestion(inst: InstructionsConfig, categories: string[]): ClassifyQuestion {
  const criteria = Object.fromEntries([
    ...categories.map((name) => [name, null]),
    [NO_CATEGORY, "none of these fits"],
  ]);
  return { type: "choice", instructions: inst.category, criteria };
}

export function enhancePrompt(inst: InstructionsConfig, draft: string) {
  return [inst.enhance, `<draft>\n${draft}\n</draft>`].join("\n\n");
}

const COMPACT_HEAD_CHARS = 40_000;
const COMPACT_TAIL_CHARS = 200_000;
const COMPACT_INSTRUCTION =
  "Summarize ONLY the earlier conversation inside <earlier_conversation> for another agent taking over the task. Keep the original goal, key decisions, constraints, file paths, completed work, and rejected approaches. Do not mention your own working directory, environment, or system instructions. Be concise and factual; output only the summary.";

function boundOmitted(omitted: string) {
  if (omitted.length <= COMPACT_HEAD_CHARS + COMPACT_TAIL_CHARS) {
    return omitted;
  }
  const head = sliceDetached(omitted, COMPACT_HEAD_CHARS);
  const tail = sliceEnd(omitted, COMPACT_TAIL_CHARS);
  return `${head}\n\n[… middle conversation omitted …]\n\n${tail}`;
}

export function handoffCompactPrompt(omitted: string) {
  return [
    COMPACT_INSTRUCTION,
    `<earlier_conversation>\n${boundOmitted(omitted)}\n</earlier_conversation>`,
  ].join("\n\n");
}
