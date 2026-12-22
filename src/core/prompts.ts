import nodePath from "node:path";

import { panWorktreeFolder } from "../shared/format.ts";
import { renderTranscript, sliceDetached, sliceEnd } from "../shared/text.ts";
import type {
  AskResult,
  ClassifyQuestion,
  Config,
  InstructionsConfig,
  Item,
  SessionInfo,
  WorktreeMode,
} from "../types.ts";
import { statusOutput } from "./git.ts";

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

/** Branch and short status of `cwd`, bounded; null when it isn't a git repo, git is unavailable or takes over 5s. */
export async function gitSnapshot(cwd: string): Promise<string | null> {
  const text = cwd && (await statusOutput(cwd, "--short"));
  const output = text?.trim();
  if (!output) {
    return null;
  }
  const lines = output.split("\n");
  const more = lines.length > GIT_LINES ? `\n… ${lines.length - GIT_LINES} more` : "";
  return `${lines.slice(0, GIT_LINES).join("\n").slice(0, GIT_CHARS)}${more}`;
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
  maxAgents: number;
  profiles: string[];
  worktree: WorktreeMode;
}

export function orchestratorInstructions(inst: InstructionsConfig, spec: OrchestratePromptSpec) {
  return [
    inst.orchestrator,
    `Limits: at most ${spec.maxAgents} live worker(s) at once; allowed profiles: ${spec.profiles.join(", ")}.`,
    spec.worktree === "worktree" ? inst.orchestratorWorktree : inst.orchestratorShared,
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

/** Older transcripts stored the coordinator instructions in the first user turn. */
const ORCHESTRATOR_BLOCK = /^<orchestrator>\n[\s\S]*?\n<\/orchestrator>\s*/u;

export function stripOrchestratorItem(items: Item[]) {
  const index = items.findIndex((i) => i.kind === "user");
  const item = items[index];
  if (item?.kind !== "user") {
    return items;
  }
  const text = item.text.replace(ORCHESTRATOR_BLOCK, "");
  return text === item.text ? items : items.with(index, { ...item, text });
}

const CURATE_TRANSCRIPT_CHARS = 4000;

export interface CurateSpec {
  session: SessionInfo;
  items: Item[];
  /** `instructions.curator` */
  instructions: string;
  categoryPrompt: string | null;
}

export interface CategoryPlan {
  names: string[];
  prompt: string | null;
  question: ClassifyQuestion;
}

const SCOPE = [
  "Choose work for professional tasks, personal for private projects and errands, or others when unclear.",
  "Group by project. Use the repository or project name from the folder and messages, preserving its spelling and hyphens. Keep all features, tasks and worktrees of one project together.",
  "Group by recurring topic such as authentication, deployment or testing. Use a reusable label across projects. Avoid individual bugs and tasks.",
] as const;

export function categoryPlan(config: Config, categories: string[]): CategoryPlan {
  const level = config.categorizationLevel;
  const scope = SCOPE[level];
  const instructions = `${config.instructions.category} ${scope}`;
  const names = level === 0 ? ["work", "personal", "others"] : categories;
  const criteria = Object.fromEntries([
    ...names.map((name) => [name, null]),
    ...(level === 0 ? [] : [[NO_CATEGORY, "none of these fits at the requested level"]]),
  ]);
  const prompt = level === 0 ? null : categoryPrompt(scope, categories);
  return { names, prompt, question: { type: "choice", instructions, criteria } };
}

function categoryPrompt(scope: string, categories: string[]) {
  const format =
    'After the short name, add a final line "category: <name>" with a short label (1-3 words).';
  const ask = `${format} ${scope}`;
  if (!categories.length) {
    return ask;
  }
  return `${ask} This label is used only if none of these fits: ${JSON.stringify(categories)}.`;
}

function curateFolder(cwd: string) {
  return panWorktreeFolder(cwd) ?? (nodePath.basename(cwd) || cwd);
}

export function curatePrompt({ session, items, instructions, categoryPrompt }: CurateSpec) {
  const meta = [
    `Title: ${session.title || "(none)"}`,
    `Current name: ${session.name ?? "(none)"}`,
    `Folder: ${curateFolder(session.cwd)}`,
    `Last message: ${session.lastMessage || "(none)"}`,
  ].join("\n");
  const asked = items.filter((item) => item.kind === "user");
  const tail = renderTranscript(asked, CURATE_TRANSCRIPT_CHARS);
  return [
    instructions,
    ...(categoryPrompt ? [categoryPrompt] : []),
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
    folder: curateFolder(session.cwd),
    userMessages: latestUserTexts(items, CURATE_TRANSCRIPT_CHARS),
  };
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
