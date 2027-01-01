import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { fakeGitHub, type FakeGitHub } from "../../test/fake-gh/server.ts";
import { withDesk } from "./harness.ts";

export async function withGitHub(run: (page: Page, github: FakeGitHub, pan: Pan) => Promise<void>) {
  const github = await fakeGitHub();
  try {
    await withDesk(async (page, pan) => run(page, github, pan));
  } finally {
    await github.close();
  }
}

export async function list(page: Page) {
  await page.keyboard.press("Meta+Shift+p");
  await page.getByRole("combobox", { name: "commands" }).fill(">pull requests");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Improve the editor" }).waitFor();
}
