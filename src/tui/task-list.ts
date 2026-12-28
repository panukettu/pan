import {
  type RenderContext,
  ScrollBoxRenderable,
  StyledText,
  TextRenderable,
  underline,
} from "@opentui/core";

import { clipCells } from "../native/cells.ts";
import { workItems, type WorkItem } from "../shared/agent-output.ts";
import type { TuiState } from "./state.ts";
import { TONE, chunk, clipRow } from "./theme.ts";

const colors = { pending: TONE.subtle, running: TONE.yellow, done: TONE.green, failed: TONE.red };

function rowText(row: WorkItem, width: number) {
  const titleWidth = row.activity ? Math.floor((width - 8) / 2) : width - 8;
  const title = clipCells(row.title, Math.max(1, titleWidth));
  return clipRow(
    [
      colors[row.status].fg(row.status.padEnd(8)),
      row.worker ? underline(TONE.cyan.fg(title)) : chunk(title),
      TONE.subtle.fg(row.activity ? ` · ${row.activity}` : ""),
    ],
    width,
  );
}

export class TaskList {
  readonly pane: ScrollBoxRenderable;
  private readonly text: TextRenderable;
  private rows: WorkItem[] = [];
  private selected: string | null = null;

  constructor(ctx: RenderContext, open: (id: string) => void) {
    this.pane = new ScrollBoxRenderable(ctx, {
      id: "task-list",
      visible: false,
      flexShrink: 0,
      paddingLeft: 1,
      verticalScrollbarOptions: {
        trackOptions: { foregroundColor: TONE.faint.color, backgroundColor: TONE.night.color },
      },
    });
    this.text = new TextRenderable(ctx, { id: "task-rows", wrapMode: "none" });
    this.text.onMouseDown = (event) => {
      const worker = this.rows[event.y - this.text.y]?.worker;
      if (event.button === 0 && worker) {
        open(worker);
      }
    };
    this.pane.add(this.text);
  }

  draw(state: TuiState, width: number, height: number) {
    const { selected, sessions, timelines } = state;
    const session = sessions.find((s) => s.id === selected);
    const timeline = timelines.get(selected ?? "");
    if (!session || !timeline?.loaded || height < 2) {
      this.pane.visible = false;
      return;
    }
    this.pane.visible = true;
    this.resetSelection(selected);
    this.rows = workItems(
      timeline.items,
      session,
      sessions,
      this.rows.map((row) => row.key),
    );
    this.pane.height = Math.min(this.rows.length, 8, Math.floor(height / 2));
    this.text.content = new StyledText(
      this.rows.flatMap((row, i) => [...(i ? [chunk("\n")] : []), ...rowText(row, width)]),
    );
  }

  private resetSelection(selected: string | null) {
    if (this.selected !== selected) {
      this.selected = selected;
      this.rows = [];
      this.pane.scrollTo(0);
    }
  }
}
