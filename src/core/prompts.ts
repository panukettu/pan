import nodePath from "node:path";

import { renderTranscript, renderTranscriptHead } from "../shared/text.ts";
import type { AskResult, Item, SessionInfo, WorktreeMode } from "../types.ts";

export interface ContextSource {
  session: SessionInfo;
  items: Item[];
  budget: number;
  /** `git status --short --branch` of the working folder, when it is a git repo */
  git?: string | null;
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

function header(source: ContextSource) {
  const { session } = source;
  return `Session: ${session.title} (${session.profile}, ${session.id})\nWorking folder: ${session.cwd}`;
}

export function handoffPrompt(source: ContextSource, targetProfile: string, instruction: string) {
  return [
    `You are taking over a task from another coding agent (${source.session.profile}). You are ${targetProfile}.`,
    "The conversation so far is below. Files it mentions are in the working folder; read them rather than trusting the transcript where it matters.",
    header(source),
    ...gitBlock(source),
    "<previous_conversation>",
    renderTranscript(source.items, source.budget),
    "</previous_conversation>",
    `Your task now: ${instruction || "Continue the work where the previous agent left off."}`,
  ].join("\n\n");
}

export function consultPrompt(source: ContextSource, question: string) {
  return [
    `Another coding agent (${source.session.profile}) wants your independent opinion. Do not modify any files; read what you need and answer concisely.`,
    header(source),
    "<their_conversation>",
    renderTranscript(source.items, source.budget),
    "</their_conversation>",
    `Question: ${question || "Review the approach taken so far. What would you do differently, and what risks do you see?"}`,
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

export function orchestratePrompt(spec: OrchestratePromptSpec) {
  const worktreeLine =
    spec.worktree === "worktree"
      ? 'Workers run in isolated git worktrees by default (paths returned by start_sessions). Instruct editing workers to commit on their branch so you can diff or merge from the main repo. Pass worktree: "none" for reviews/checks that need shell commands (e.g. git diff/tests) in cwd without a branch, or read_only: true for file-reading research with no edits or shell.'
      : "Workers share this working folder; partition file ownership so parallel workers do not clobber each other.";
  const reuseLine =
    spec.worktree === "worktree"
      ? 'Decide between send_to_sessions and start_sessions rather than always spawning fresh: reuse an idle or released worker via send_to_sessions for follow-ups/fixes on its task or branch, or another pass on a worktree: "none" / read_only worker with relevant context (resuming restores its original branch, not current HEAD). Use start_sessions for parallel work, clean context, or edits needing a fresh branch from HEAD. Release idle workers you are not immediately messaging; send_to_sessions resumes them later.'
      : "Decide between send_to_sessions and start_sessions rather than always spawning fresh: reuse an idle or released worker via send_to_sessions for follow-ups, fixes, or related work that benefits from its context. Use start_sessions for parallel work or clean context. Release idle workers you are not immediately messaging; send_to_sessions resumes them later.";
  return [
    "<orchestrator>",
    "You are running in panchestrator mode: plan the task, delegate independent work to worker sessions over pan's MCP tools, verify results, and synthesize the final answer.",
    "Tools: start_sessions (spawn new workers, each on its own model/effort when given; supports read_only and worktree), send_to_sessions (follow up, steer, or resume a released worker), read_session (inspect transcript), interrupt_session (stop a stuck worker), release_session (stop an idle worker's process to free RAM/slots and clean worktrees; stays resumable), wait_sessions (rare; short explicit waits only).",
    "After dispatching workers, report what is running and end your turn — do not block on wait_sessions. Pan pushes a `[pan] worker update:` message into this session when workers finish, wait on a user prompt, error, or exit.",
    `Limits: at most ${spec.maxAgents} live worker(s) at once; allowed profiles: ${spec.profiles.join(", ")}.`,
    worktreeLine,
    reuseLine,
    "If a worker update reports a waiting state (pending user permission or question), inform the user what it is waiting on instead of looping.",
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
  /** the categories to choose from; null asks for no category */
  categories: string[] | null;
}

function categoryAsk(categories: string[]) {
  const known = categories.length > 0 ? categories.join(", ") : "(none yet)";
  return [
    `Then, on its own last line, write "category: <name>" for the category this session fits. Existing categories: ${known}.`,
    "Prefer an existing category; only when none fits, propose a short new one (1-3 words).",
  ].join(" ");
}

export function curatePrompt({ session, items, instructions, categories }: CurateSpec) {
  const meta = [
    `Title: ${session.title || "(none)"}`,
    `Current name: ${session.name ?? "(none)"}`,
    `Folder: ${nodePath.basename(session.cwd) || session.cwd}`,
    `Last message: ${session.lastMessage || "(none)"}`,
  ].join("\n");
  const head = renderTranscriptHead(items, CURATE_TRANSCRIPT_CHARS);
  return [
    instructions,
    ...(categories ? [categoryAsk(categories)] : []),
    meta,
    ...(head ? [`<transcript_head>\n${head}\n</transcript_head>`] : []),
  ].join("\n\n");
}

export function enhancePrompt(draft: string) {
  return [
    "Rewrite the following draft into a clearer, more specific prompt for a coding agent.",
    "Preserve the original intent, language, file paths, identifiers, and constraints.",
    "Output ONLY the rewritten prompt with no preamble, explanation, or surrounding quotes.",
    `<draft>\n${draft}\n</draft>`,
  ].join("\n\n");
}
