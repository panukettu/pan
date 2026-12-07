import type { ProgramStatus } from "@opentui/core";

import { sessionLabel, type TuiState, waitingIds } from "./state.ts";

const APP = "pan";
/** OSC 7501 allows 2048 bytes; a notification shows far less */
const MESSAGE_CHARS = 200;
/** pan's own vars, for `pan open` to reach the same host */
const PAN_VARS = ["PAN_HOME", "PAN_PORT"];

/** The sessions a status is about, as one line without control characters. */
function aboutSessions(state: TuiState, ids: string[]) {
  const labels = ids.map((id) => sessionLabel(state, id)).join(", ");
  return labels.replace(/\p{Cc}+/gu, " ").slice(0, MESSAGE_CHARS);
}

/**
 * What all of pan's sessions add up to: waiting on the user beats running beats a failed turn. Once anything
 * worked, a quiet pan is done rather than idle.
 */
export function programStatus(state: TuiState, last: ProgramStatus["state"]): ProgramStatus {
  if (state.prompts.length > 0) {
    const permission = state.prompts.some((p) => p.kind === "permission");
    const message = aboutSessions(state, waitingIds(state));
    return { state: "blocked", kind: permission ? "permission" : "question", app: APP, message };
  }
  if (state.turns.size > 0) {
    return { state: "working", app: APP };
  }
  const failed = state.sessions.filter((s) => s.state === "error").map((s) => s.id);
  if (failed.length > 0) {
    return { state: "error", app: APP, message: aboutSessions(state, failed) };
  }
  return { state: last === "idle" ? "idle" : "done", app: APP };
}

export function sameStatus(a: ProgramStatus, b: ProgramStatus) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Rex sets REX_BLOCK in its terminals: its CLI splits that pane. */
export function rexBlock(env: Record<string, string | undefined>) {
  return env["REX_BLOCK"] || null;
}

/** A session's native CLI in a Rex pane beside pan's, through `pan open`; `pan` runs pan's CLI. */
export async function openBesideInRex(block: string, pan: string[], id: string) {
  const vars = PAN_VARS.filter((name) => process.env[name]).flatMap((name) => ["--env", name]);
  const proc = Bun.spawn(
    ["rex", "run", "--split", "right", "-b", block, ...vars, "--", ...pan, "open", id],
    { stdout: "ignore", stderr: "pipe" },
  );
  if ((await proc.exited) !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`rex run: ${stderr.trim()}`);
  }
}
