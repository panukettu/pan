import { StyledText, type TextChunk } from "@opentui/core";

import { fit, wrapCells } from "../native/cells.ts";
import { ARENA_USAGE, pollArena, runArenaCommand } from "../shared/arena.ts";
import type { ArenaEntry, ArenaRun, PanClient } from "../types.ts";
import type { CommandResult } from "./commands.ts";
import type { TuiState } from "./state.ts";
import { chunk, TONE } from "./theme.ts";

export interface ArenaPanel {
  run: ArenaRun;
  selected: string;
}

export async function arenaCommand(
  client: PanClient,
  state: TuiState,
  arg: string,
): Promise<CommandResult> {
  if (!state.experimental.arena) {
    throw new Error("unknown command /arena");
  }
  const { run, runs, selected } = await runArenaCommand(client, {
    arg,
    cwd: state.cwd,
    current: state.output?.arena?.run.id,
  });
  if (run) {
    return { output: { text: "", raw: true, arena: { run, selected } } };
  }
  const lines = runs.map((r) => `/arena ${r.id}  ${r.prompt}`);
  return { output: { text: [ARENA_USAGE, ...lines].join("\n"), raw: true } };
}

export async function watchArena(
  client: PanClient,
  panel: ArenaPanel,
  active: () => boolean,
  redraw: () => void,
) {
  await pollArena(client, panel.run, active, (run) => {
    panel.run = run;
    redraw();
  });
}

function column(entry: ArenaEntry, width: number) {
  const { identity, label, state, reply, diff } = entry;
  const lines = [`${label} · ${state}`];
  if (identity) {
    const { profile, model, effort, sessionId, branch, cwd } = identity;
    lines.push([profile, model, effort].filter(Boolean).join(" · "), sessionId ?? "", branch, cwd);
  }
  lines.push("", reply, "", diff || "no changes");
  return lines.flatMap((line) =>
    line.split("\n").flatMap((row) => wrapCells(row.replaceAll("\t", "  "), width)),
  );
}

function paint(text: string, index: number) {
  if (index === 0) {
    return TONE.accent.fg(text);
  }
  if (text.startsWith("+")) {
    return TONE.green.fg(text);
  }
  if (text.startsWith("-")) {
    return TONE.red.fg(text);
  }
  return chunk(text);
}

function heading({ id, prompt, revealed, winner, entries }: ArenaRun) {
  const result = winner ? `winner ${winner}` : "no winner";
  const controls = revealed ? result : "/arena pick A|none · /arena stop";
  const rows: TextChunk[] = [TONE.cream.fg(`arena ${id} · ${controls}\n${prompt}\n`)];
  for (const { label, cleanupError } of entries) {
    if (cleanupError) {
      rows.push(TONE.red.fg(`${label} · ${cleanupError}\n`));
    }
  }
  return rows;
}

export function arenaText({ run, selected }: ArenaPanel, width: number) {
  const narrow = width < run.entries.length * 38;
  const entries = narrow ? run.entries.filter((e) => e.label === selected) : run.entries;
  const size = Math.max(1, Math.floor((width + 3) / entries.length) - 3);
  const columns = entries.map((e) => column(e, size));
  const rows = heading(run);
  if (narrow) {
    rows.push(TONE.cyan.fg(`/arena ${run.entries.map((e) => e.label).join("|")}\n`));
  }
  const height = Math.max(...columns.map((c) => c.length));
  for (let i = 0; i < height; i += 1) {
    for (const [j, col] of columns.entries()) {
      rows.push(paint(fit(col[i] ?? "", size), i), chunk(j === columns.length - 1 ? "\n" : " │ "));
    }
  }
  return new StyledText(rows);
}
