import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { wire } from "../../src/shared/wire.ts";
import { readAppIcon, saveAppIcon } from "../app-icon.ts";

test("app icon defaults to primary, persists a choice and ignores unknown values", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "pan-icon-"));
  expect(await readAppIcon(home)).toBe("primary");

  await saveAppIcon(home, "tertiary");
  expect(await readAppIcon(home)).toBe("tertiary");

  await expect(saveAppIcon(home, wire("bogus"))).rejects.toThrow("unknown app icon");
  await Bun.write(path.join(home, "desktop", "app-icon"), "bogus");
  expect(await readAppIcon(home)).toBe("primary");
});
