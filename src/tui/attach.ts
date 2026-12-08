import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { imageType } from "../shared/images.ts";

/** A pasted word: a backslash-escaped character, a quoted run, or anything but whitespace, quotes and backslashes. */
const WORD = /(?:\\.|'[^']*'|"[^"]*"|[^\s\\'"])+/gu;

function unquoted(word: string) {
  return word.replaceAll(
    /'(?<single>[^']*)'|"(?<double>[^"]*)"|\\(?<escaped>.)/gu,
    (_, single, double, escaped) => String(single ?? double ?? escaped),
  );
}

/**
 * The images a paste names, as a terminal types files dropped on it: absolute paths, spaces escaped or quoted;
 * null when the paste is anything else.
 */
export function pastedImages(text: string): string[] | null {
  const paths = (text.trim().match(WORD) ?? []).map(unquoted);
  const images = paths.length > 0 && paths.every((p) => p.startsWith("/") && imageType(p));
  return images ? paths : null;
}

/** As AppleScript: the clipboard's image as PNG into the file named by the first argument. */
const SAVE_CLIPBOARD = [
  "on run argv",
  "set png to the clipboard as «class PNGf»",
  "set out to open for access (POSIX file (item 1 of argv)) with write permission",
  "write png to out",
  "close access out",
  "end run",
];

/** The clipboard's image saved as a PNG file (a screenshot taken to the clipboard); null without one. */
export async function clipboardImage() {
  const path = nodePath.join(tmpdir(), `pan-paste-${randomUUID()}.png`);
  const script = SAVE_CLIPBOARD.flatMap((line) => ["-e", line]);
  const child = Bun.spawn(["osascript", ...script, path], { stdout: "ignore", stderr: "ignore" });
  return (await child.exited) === 0 ? path : null;
}
