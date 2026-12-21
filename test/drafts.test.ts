import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { listFiles } from "../src/core/files.ts";
import {
  addAttachment,
  EMPTY_DRAFT,
  formatMarker,
  prepareSend,
  removeAttachment,
  savedDrafts,
  syncAttachments,
} from "../src/shared/drafts.ts";
import { footerStats } from "../src/shared/format.ts";
import { applyMention, fileMatches, mentionAt, MentionFiles } from "../src/shared/mentions.ts";
import { loadTuiStore, saveTuiStore } from "../src/tui/persist.ts";

const shot = {
  kind: "image",
  name: "shot.png",
  path: "/one/shot.png",
  preview: "data:image/png;base64,abc",
} as const;
const file = { kind: "file", name: "a b.ts", path: "/src/a b.ts" } as const;

test("mentions complete only the word at the caret and preserve the rest of the draft", () => {
  expect(mentionAt("a@b", 3)).toBeNull();
  expect(mentionAt("model@high", 10)).toBeNull();
  const text = "read\n@sr next";
  const mention = mentionAt(text, 8)!;
  expect(mention.prefix).toBe("sr");
  expect(applyMention(text, mention, "src/app.ts")).toEqual({
    text: "read\n@src/app.ts next",
    cursor: 17,
  });
  expect(mentionAt("read @", 6)?.prefix).toBe("");
  expect(mentionAt("read @a ", 8)).toBeNull();
});

test("path and basename prefixes outrank fuzzy matches and the list is bounded", () => {
  expect(fileMatches(["demo/something-red", "lib/Src.ts", "src/a", "other"], "sr")).toEqual([
    "src/a",
    "lib/Src.ts",
    "demo/something-red",
  ]);
  expect(
    fileMatches(
      Array.from({ length: 20 }, (_, i) => String(i)),
      "",
    ),
  ).toHaveLength(12);
});

test("mixed attachments reach the provider as paths and images without damaging whitespace", () => {
  expect(formatMarker("image", 1, shot.name)).toBe("[Image #1: shot.png]");
  const draft = addAttachment(
    addAttachment({ text: "review\n  this", attachments: [] }, shot),
    file,
  );
  expect(draft.text).toBe("review\n  this [Image #1: shot.png] [File #1: a b.ts]");
  expect(prepareSend(draft)).toEqual({ text: "review\n  this /src/a b.ts", images: [shot.path] });
  expect(prepareSend(removeAttachment(draft, file))).toEqual({
    text: "review\n  this",
    images: [shot.path],
  });
  const inline = addAttachment({ text: "look", attachments: [] }, shot);
  expect(prepareSend(syncAttachments(inline, inline.text + "here")).text).toBe("look here");
  expect(syncAttachments(draft, "review")).toEqual({ text: "review", attachments: [] });
});

test("deleting an earlier token keeps the correct same-name image, even after reload", () => {
  const other = { ...shot, path: "/two/shot.png" };
  const draft = addAttachment(addAttachment(EMPTY_DRAFT, shot), other);
  const edited = syncAttachments(draft, "[Image #2: shot.png]");
  expect(prepareSend(edited)).toEqual({ text: "", images: [other.path] });
  expect(syncAttachments(edited, edited.text.slice(0, -1))).toEqual(EMPTY_DRAFT);
  expect(prepareSend(addAttachment(edited, shot)).images).toEqual([other.path, shot.path]);
});

test("only nonempty drafts persist, without previews, and a restored attachment still sends", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "pan-drafts-"));
  try {
    const drafts = savedDrafts({ a: addAttachment(EMPTY_DRAFT, shot), b: EMPTY_DRAFT });
    await saveTuiStore(cwd, { categorized: false, categories: {}, categoryColors: {}, drafts });
    const store = await loadTuiStore(cwd);
    expect(Object.keys(store.drafts!)).toEqual(["a"]);
    expect(JSON.stringify(store)).not.toContain("base64");
    expect(prepareSend(store.drafts!["a"]!).images).toEqual([shot.path]);
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test("file listing respects git ignores and returns sorted cwd-relative paths inside and outside git", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "pan-files-"));
  try {
    for (const name of ["pkg/z.ts", "pkg/a b.ts", "pkg/node_modules/a", "other"]) {
      await Bun.write(path.join(cwd, name), "");
    }
    expect(await listFiles(cwd)).toEqual(["other", "pkg/a b.ts", "pkg/z.ts"]);
    await Bun.write(path.join(cwd, ".gitignore"), "node_modules/\n*.tmp\n");
    await Bun.write(path.join(cwd, "pkg/no.tmp"), "");
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "add", "pkg/z.ts"], { cwd }).exitCode).toBe(0);
    expect(await listFiles(path.join(cwd, "pkg"))).toEqual(["a b.ts", "z.ts"]);
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test("file listing outside git skips folders it cannot read", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "pan-files-"));
  try {
    for (const name of ["locked/secret.ts", "open/a.ts", "top.ts"]) {
      await Bun.write(path.join(cwd, name), "");
    }
    await chmod(path.join(cwd, "locked"), 0o000);
    expect(await listFiles(cwd)).toEqual(["open/a.ts", "top.ts"]);
  } finally {
    await chmod(path.join(cwd, "locked"), 0o700);
    await rm(cwd, { recursive: true });
  }
});

test("footer shows reported telemetry only, with an inclusive cache denominator", () => {
  const usage = {
    usedTokens: 72_000,
    windowTokens: 200_000,
    inputTokens: 72_000,
    cacheReadTokens: 63_360,
    costUsd: 0.14,
  };
  expect(footerStats(usage, 12).map((stat) => stat.text)).toEqual([
    "ctx 36% · 72k",
    "88% cache",
    "$0.14",
    "12ms",
  ]);
  expect(
    footerStats({ usedTokens: 83, windowTokens: null }, null).map((stat) => stat.text),
  ).toEqual(["ctx 83"]);
  expect(footerStats(null, null)).toEqual([]);
});

test("concurrent completions share a listing within each cwd", async () => {
  const calls: string[] = [];
  const api = {
    listFiles: async (cwd: string) => {
      calls.push(cwd);
      return [cwd + ".ts"];
    },
  };
  const files = new MentionFiles();
  const result = await Promise.all(["a", "a", "b", "a"].map(async (cwd) => files.load(api, cwd)));
  expect(result).toEqual([["a.ts"], ["a.ts"], ["b.ts"], ["a.ts"]]);
  expect(calls).toEqual(["a", "b"]);
});

test("completions retry a listing that failed instead of reusing the failure", async () => {
  let calls = 0;
  const api = {
    listFiles: async (cwd: string) => {
      calls += 1;
      if (calls === 1) {
        throw new Error("host unreachable");
      }
      return [cwd + ".ts"];
    },
  };
  const files = new MentionFiles();
  expect(await files.load(api, "a")).toEqual([]);
  expect(await files.load(api, "a")).toEqual(["a.ts"]);
  expect(await files.load(api, "a")).toEqual(["a.ts"]);
  expect(calls).toBe(2);
});

test("saved drafts keep the latest 50 entries within the storage budget", () => {
  const entries = Array.from({ length: 55 }, (_, i) => [
    `id-${i}`,
    { text: String(i), attachments: [] },
  ]);
  const drafts = savedDrafts({
    ...Object.fromEntries(entries),
    oversized: { text: "x".repeat(600_000), attachments: [] },
  });
  expect(Object.keys(drafts)).toHaveLength(50);
  expect(Object.keys(drafts).at(0)).toBe("id-5");
  expect(Object.keys(drafts).at(-1)).toBe("id-54");
});
