import { runArenaCommand } from "../src/shared/arena.ts";
import type { ArenaRun, ArenaSummary } from "../src/types.ts";
import type { Workspace } from "./desk.ts";

export interface ArenaView {
  run: ArenaRun | null;
  runs: ArenaSummary[];
  selected: string;
}

interface Panel {
  current: string | undefined;
  show: (view: ArenaView) => void;
}

const panels = new WeakMap<Workspace, Panel>();

export function registerArena(desk: Workspace, panel: Panel) {
  panels.set(desk, panel);
  return () => {
    panels.delete(desk);
  };
}

export async function openArena(desk: Workspace, arg: string) {
  const panel = panels.get(desk);
  if (!panel) {
    throw new Error("unknown command /arena");
  }
  const { current } = panel;
  const view = await runArenaCommand(desk.api, { arg, current, cwd: desk.snapshot().cwd });
  panel.show({ ...view, runs: view.runs ?? (await desk.api.arenas()) });
}
