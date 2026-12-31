import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";

import { shareSkillsWithAgy } from "../src/core/skills.ts";
import { claudeDriver } from "../src/providers/claude/index.ts";
import { codexDriver } from "../src/providers/codex/index.ts";
import { tempHome } from "./fake-driver.ts";
import { afterFirstTurn, afterTurnOf, fakeCli, panOn } from "./fakes/harness.ts";

const clis = [fakeCli("claude"), fakeCli("codex")];
const saved = process.env["PAN_HOME"];
const skills = () => path.join(process.env["PAN_HOME"]!, "skills");

beforeAll(async () => {
  process.env["PAN_HOME"] = tempHome();
  await Bun.write(path.join(skills(), "release/SKILL.md"), "---\nname: release\n---\n");
});

afterAll(() => {
  for (const cli of clis.toReversed()) cli.remove();
  process.env["PAN_HOME"] = saved;
});

test("claude offers pan's skills by their bare name and runs them, as a command or a first message", async () => {
  const pan = panOn(claudeDriver([]));
  const { id } = await afterFirstTurn(pan, "claude", "/release patch");
  const { commands, items } = await pan.detail(id);
  expect(commands.map((c) => c.name)).toEqual(["release", "compact", "review"]);
  expect(items.at(-1)).toMatchObject({ kind: "assistant", text: "heard: /pan:release patch" });
  const ran = await afterTurnOf(pan, id, async () =>
    pan.runCommand({ id, name: "release", args: "minor" }),
  );
  expect(ran).toBe("heard: /pan:release minor");
  await pan.dispose();
});

test("a claude command of the same name keeps it, and pan's skill keeps its prefix", async () => {
  await Bun.write(path.join(skills(), "review/SKILL.md"), "---\nname: review\n---\n");
  const pan = panOn(claudeDriver([]));
  const { id } = await afterFirstTurn(pan, "claude", "hello");
  const names = (await pan.detail(id)).commands.map((c) => c.name);
  expect(names.toSorted()).toEqual(["compact", "pan:review", "release", "review"]);
  rmSync(path.join(skills(), "review"), { recursive: true });
  await pan.dispose();
});

test("codex offers pan's skills and runs one with its skill item", async () => {
  const pan = panOn(codexDriver());
  const { id } = await afterFirstTurn(pan, "codex", "hello");
  expect((await pan.detail(id)).commands.map((c) => c.name)).toContain("release");
  const ran = await afterTurnOf(pan, id, async () =>
    pan.runCommand({ id, name: "release", args: "patch" }),
  );
  expect(ran).toBe(`skill release ${skills()}/release/SKILL.md: $release patch`);
  await pan.dispose();
});

test("agy's skills.json gets pan's folder once, beside the entries it has", async () => {
  const file = path.join(tempHome(), "config/skills.json");
  const own = { path: "~/.agents/skills", include_only: ["rex"] };
  await Bun.write(file, JSON.stringify({ entries: [own] }));
  shareSkillsWithAgy(file);
  shareSkillsWithAgy(file);
  expect(await Bun.file(file).json()).toEqual({ entries: [own, { path: skills() }] });
});

test("without skills nothing is loaded or written", () => {
  const home = process.env["PAN_HOME"];
  process.env["PAN_HOME"] = tempHome();
  mkdirSync(skills());
  const file = path.join(process.env["PAN_HOME"]!, "skills.json");
  shareSkillsWithAgy(file);
  expect(Bun.file(file).size).toBe(0);
  process.env["PAN_HOME"] = home;
});
