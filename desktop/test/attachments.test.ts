import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { saveAttachment } from "../native.ts";

const home = await mkdtemp(path.join(tmpdir(), "pan-attachments-"));
afterAll(async () => rm(home, { recursive: true }));

function dataUrl(type: string, text: string) {
  return `data:${type};base64,${Buffer.from(text).toString("base64")}`;
}

test("attachments save under the host's desktop folder with sanitized names", async () => {
  const notes = await saveAttachment(home, {
    kind: "file",
    name: "my notes (v2).md$x",
    data: dataUrl("text/markdown", "# hi"),
  });
  expect(notes.startsWith(path.join(home, "desktop", "attachments"))).toBe(true);
  expect(path.basename(notes)).toBe("my_notes__v2_.mdx");
  expect(await Bun.file(notes).text()).toBe("# hi");
  const logo = await saveAttachment(home, {
    kind: "file",
    name: "logo.svg",
    data: dataUrl("image/svg+xml", "<svg/>"),
  });
  expect(path.basename(logo)).toBe("logo.svg");
});

test("an image the webview gave no type saves in the format its name says", async () => {
  const shot = await saveAttachment(home, {
    kind: "image",
    name: "shot.PNG",
    data: dataUrl("application/octet-stream", "png"),
  });
  expect(path.basename(shot)).toBe("shot.png");
  await expect(
    saveAttachment(home, {
      kind: "image",
      name: "photo.heic",
      data: dataUrl("image/heic", "heic"),
    }),
  ).rejects.toThrow("unsupported attachment");
});
