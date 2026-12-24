import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import Electrobun, {
  type BrowserWindow,
  type Display,
  type Rectangle,
  Screen,
} from "electrobun/main";

import { errorText } from "../src/shared/errors.ts";
import { wire } from "../src/shared/wire.ts";

interface Placement extends Rectangle {
  display: number;
}

const initial = { width: 1180, height: 780 };

function displays() {
  return Screen.getAllDisplays().filter(
    ({ workArea }) => workArea.width > 0 && workArea.height > 0,
  );
}

function fit(frame: Placement, area: Rectangle) {
  const width = Math.min(area.width, Math.max(frame.width, 640));
  const height = Math.min(area.height, Math.max(frame.height, 420));
  return {
    x: area.x + Math.max(0, Math.min(frame.x, area.width - width)),
    y: area.y + Math.max(0, Math.min(frame.y, area.height - height)),
    width,
    height,
  };
}

export async function windowFrame(home: string) {
  const screens = displays();
  try {
    const file = Bun.file(path.join(home, "desktop/window.json"));
    const frame = wire<Placement>(await file.json());
    const screen = screens.find(({ id }) => id === frame.display);
    if (screen && [frame.x, frame.y, frame.width, frame.height].every(Number.isFinite)) {
      return fit(frame, screen.workArea);
    }
  } catch {
    // First launch or an unreadable preference.
  }
  const area = screens.find(({ isPrimary }) => isPrimary)?.workArea;
  if (!area) {
    return initial;
  }
  return {
    width: Math.min(initial.width, area.width),
    height: Math.min(initial.height, area.height),
  };
}

function contains({ bounds }: Display, frame: Rectangle) {
  const x = frame.x + frame.width / 2;
  const y = frame.y + frame.height / 2;
  return (
    x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height
  );
}

function save(home: string, window: BrowserWindow) {
  if (window.isFullScreen() || window.isMaximized()) {
    return;
  }
  const frame = window.getFrame();
  const screen = displays().find((display) => contains(display, frame));
  if (!screen) {
    return;
  }
  const x = frame.x - screen.workArea.x;
  const y = frame.y - screen.workArea.y;
  const directory = path.join(home, "desktop");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, "window.json"),
    JSON.stringify({ ...frame, display: screen.id, x, y }),
  );
}

export function rememberFrame(home: string, window: BrowserWindow) {
  let closed = false;
  const persist = () => {
    if (closed) {
      return;
    }
    closed = true;
    try {
      save(home, window);
    } catch (error) {
      process.stderr.write(`cannot remember window position: ${errorText(error)}\n`);
    }
  };
  window.on("will-close", persist);
  Electrobun.events.on("before-quit", persist);
}
