import { renderTranscript } from "../shared/text.ts";
import type { AskResult, Item, SessionInfo } from "../types.ts";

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

export function handoffPrompt(source: ContextSource, targetLabel: string, instruction: string) {
  return [
    `You are taking over a task from another coding agent (${source.session.profile}). You are ${targetLabel}.`,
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

export async function withFiles(text: string, files: string[]) {
  if (files.length === 0) {
    return text;
  }
  const bodies = await Promise.all(
    files.map(async (path) => `<file path="${path}">\n${await Bun.file(path).text()}\n</file>`),
  );
  return `${text}\n\n${bodies.join("\n\n")}`;
}
