import { expect, test } from "bun:test";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { VERSION } from "../../src/shared/version.ts";
import { tempHome } from "../../test/fake-driver.ts";

const root = path.resolve(import.meta.dir, "../..");
const cli = path.join(root, "dist/pan-darwin-arm64");
const zip = path.join(root, "dist/pan-desktop-darwin-arm64.zip");

async function install(home: string, desktop?: string) {
  const args = desktop ? ["--desktop"] : [];
  return Bun.$`bash ${path.join(root, "install.sh")} ${args}`
    .env({
      PATH: `${home}/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: home,
      PAN_HOME: path.join(home, ".pan"),
      PAN_BIN_URL: pathToFileURL(cli).href,
      PAN_DESKTOP_URL: pathToFileURL(desktop ?? zip).href,
    })
    .quiet()
    .nothrow();
}

test("the release installs the CLI alone or a matching desktop and CLI, and upgrades in place", async () => {
  const home = tempHome();
  const app = path.join(home, "Applications/pan.app");
  const metadata = path.join(app, "Contents/Resources/version.json");
  expect((await install(home)).exitCode).toBe(0);
  expect(await Bun.file(metadata).exists()).toBe(false);
  const first = await install(home, zip);
  expect(first.stderr.toString()).toBe("");
  expect(first.exitCode).toBe(0);
  expect(await Bun.file(metadata).json()).toMatchObject({ version: VERSION, channel: "stable" });
  await Bun.$`codesign --verify --deep --strict ${app}`.quiet();
  await Bun.write(path.join(app, "obsolete"), "");
  expect((await install(home, zip)).exitCode).toBe(0);
  expect(await Bun.file(path.join(app, "obsolete")).exists()).toBe(false);
  const bin = path.join(home, ".pan/bin/pan");
  const result = await Bun.$`${bin} version`
    .env({ ...process.env, PAN_HOME: path.join(home, ".pan") })
    .text();
  expect(result.split("\n")[0]).toBe("pan " + VERSION);
}, 30000);

test("a bad app checksum leaves the previous CLI and app untouched", async () => {
  const home = tempHome();
  const bin = path.join(home, ".pan/bin/pan");
  const bad = path.join(home, path.basename(zip));
  const app = path.join(home, "Applications/pan.app/Contents/Info.plist");
  await Bun.write(app, "original app");
  await Bun.write(bin, "original");
  await Bun.write(bad, "truncated");
  await Bun.write(bad + ".sha256", Bun.file(zip + ".sha256"));
  const result = await install(home, bad);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("Checksum mismatch");
  expect(await Bun.file(bin).slice(0, 20).text()).toBe("original");
  expect(await Bun.file(app).text()).toBe("original app");
}, 15000);

test("failed replacement of either download preserves the installed pair", async () => {
  const home = tempHome();
  const bin = path.join(home, ".pan/bin/pan");
  const marker = path.join(home, "Applications/pan.app/marker");
  const move = path.join(home, "bin/mv");
  expect((await install(home, zip)).exitCode).toBe(0);
  await Bun.write(bin, "original CLI");
  await Bun.write(marker, "original app");
  for (const source of ["pan.app", "pan-darwin-arm64"]) {
    await Bun.write(
      move,
      `#!/bin/bash
for arg in "$@"; do
  [[ "$arg" == "$HOME/Applications/.pan."*/${source} ]] && exit 1
done
exec /bin/mv "$@"
`,
    );
    await Bun.$`chmod +x ${move}`;
    expect((await install(home, zip)).exitCode).not.toBe(0);
    expect(await Bun.file(bin).slice(0, 20).text()).toBe("original CLI");
    expect(await Bun.file(marker).text()).toBe("original app");
  }
}, 30000);
