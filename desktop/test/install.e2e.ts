import { expect, test } from "bun:test";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Pan } from "../../src/core/pan.ts";
import { serve } from "../../src/server/server.ts";
import { VERSION } from "../../src/shared/version.ts";
import { fakeDrivers, tempHome, testConfig } from "../../test/fake-driver.ts";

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
  const original = JSON.stringify({ CFBundleIdentifier: "dev.pk.pan" });
  await Bun.write(app, original);
  await Bun.write(bin, "original");
  await Bun.write(bad, "truncated");
  await Bun.write(bad + ".sha256", Bun.file(zip + ".sha256"));
  const result = await install(home, bad);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("Checksum mismatch");
  expect(await Bun.file(bin).slice(0, 20).text()).toBe("original");
  expect(await Bun.file(app).text()).toBe(original);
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

async function launcher(home: string) {
  const open = path.join(home, "bin/open");
  await Bun.write(open, '#!/bin/bash\nprintf "%s\\n" "$@" > "$HOME/opened"\n');
  await Bun.$`chmod +x ${open}`;
  return {
    PATH: `${home}/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    PAN_HOME: path.join(home, ".pan"),
    PAN_PORT: "0",
    PAN_VERSION: "v0.0.1",
    PAN_BIN_URL: "file:///missing-cli",
    PAN_DESKTOP_URL: pathToFileURL(zip).href,
  };
}

test("the installed CLI downloads the matching desktop once, starts the host and opens it from either spelling", async () => {
  const home = tempHome();
  const env = await launcher(home);
  expect((await install(home)).exitCode).toBe(0);
  const bin = path.join(home, ".pan/bin/pan");
  const app = path.join(home, "Applications/pan.app");
  const info = path.join(env.PAN_HOME, "daemon.json");
  const opened = path.join(home, "opened");
  try {
    await Bun.$`${bin} --desktop`.cwd(home).env(env).quiet();
    const daemon = await Bun.file(info).text();
    const args = (await Bun.file(opened).text()).split("\n");
    expect(args).toContain(app);
    expect(args).toContain("-n");
    expect(args).toContain("PAN_HOME=" + env.PAN_HOME);
    expect(args).toContain("PAN_PROJECT=" + home);
    expect(await Bun.file(path.join(app, "Contents/Resources/version.json")).json()).toMatchObject({
      version: VERSION,
    });
    await Bun.file(opened).delete();
    const offline = { ...env, PAN_DESKTOP_URL: "file:///missing-desktop" };
    await Bun.$`${bin} desktop`.cwd(home).env(offline).quiet();
    expect(await Bun.file(info).text()).toBe(daemon);
    expect(await Bun.file(opened).text()).toContain(app);
  } finally {
    if (await Bun.file(info).exists()) await Bun.$`${bin} kill`.env(env).quiet();
  }
}, 30000);

test("a failed desktop upgrade preserves the previous app and never opens it or starts a host", async () => {
  const home = tempHome();
  const env = await launcher(home);
  const app = path.join(home, "Applications/pan.app");
  const plist = path.join(app, "Contents/Info.plist");
  await Bun.$`ditto -x -k ${zip} ${path.dirname(app)}`;
  await Bun.$`plutil -replace CFBundleVersion -string 0.0.1 ${plist}`;
  await Bun.$`codesign --force --deep --sign - ${app}`.quiet();
  const missing = { ...env, PAN_DESKTOP_URL: "file:///missing-archive" };
  const failed = await Bun.$`${cli} desktop`.env(missing).quiet().nothrow();
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr.toString()).toContain("desktop");
  expect(await Bun.file(plist).text()).toContain("0.0.1");
  expect(await Bun.file(path.join(home, "opened")).exists()).toBe(false);
  expect(await Bun.file(path.join(env.PAN_HOME, "daemon.json")).exists()).toBe(false);
  const remote = { ...env, PAN_DESKTOP_HOST: "studio" };
  await Bun.$`${cli} --desktop`.env(remote).quiet();
  expect(await Bun.file(plist).text()).toContain(VERSION);
  expect(await Bun.file(path.join(home, "opened")).text()).toContain("PAN_DESKTOP_HOST=studio");
  expect(await Bun.file(path.join(env.PAN_HOME, "daemon.json")).exists()).toBe(false);
}, 15000);

test("desktop ignores project download redirects, pins the CLI tag and requires a checksum", async () => {
  const home = tempHome();
  const env = await launcher(home);
  const curl = path.join(home, "bin/curl");
  await Bun.write(
    curl,
    `#!/bin/bash
echo "$2" >> "$HOME/downloads"
[[ "$2" == *.sha256 ]] && exit 22
echo incomplete > "$4"
`,
  );
  await Bun.$`chmod +x ${curl}`;
  await Bun.write(
    path.join(home, ".env"),
    "PAN_DESKTOP_URL=file:///redirect.zip\nPAN_REPO=wrong/repo\n",
  );
  const { PAN_DESKTOP_URL: _url, ...shell } = env;
  const result = await Bun.$`${cli} --desktop`.cwd(home).env(shell).quiet().nothrow();
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("Missing checksum");
  const url = `https://github.com/panukettu/pan/releases/download/v${VERSION}/pan-desktop-darwin-arm64.zip`;
  expect(await Bun.file(path.join(home, "downloads")).text()).toBe(`${url}\n${url}.sha256\n`);
  expect(await Bun.file(path.join(home, "opened")).exists()).toBe(false);
});

test("an older local host keeps its matching desktop app when the CLI is upgraded", async () => {
  const home = tempHome();
  const env = await launcher(home);
  const plist = path.join(home, "Applications/pan.app/Contents/Info.plist");
  const previous = JSON.stringify({ CFBundleIdentifier: "dev.pk.pan", CFBundleVersion: "0.0.1" });
  await Bun.write(plist, previous);
  const pan = new Pan({ config: testConfig(env.PAN_HOME), drivers: fakeDrivers().drivers });
  pan.version = async () => "0.0.1";
  const token = crypto.randomUUID();
  const daemon = serve(pan, 0, { token });
  try {
    await Bun.write(
      path.join(env.PAN_HOME, "daemon.json"),
      JSON.stringify({
        port: daemon.port,
        token,
        home: env.PAN_HOME,
        pid: process.pid,
      }),
    );
    const result = await Bun.$`${cli} --desktop`.env(env).quiet().nothrow();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("pan host is running 0.0.1");
    expect(await Bun.file(plist).text()).toBe(previous);
    expect(await Bun.file(path.join(home, "opened")).exists()).toBe(false);
  } finally {
    await daemon.stop(true);
    await pan.dispose();
  }
}, 15000);

test("Rex opens the default CLI against the custom Pan home with a minimal PATH", async () => {
  const home = tempHome();
  const custom = path.join(home, "other home");
  const rex = path.join(home, "bin/rex");
  const pan = path.join(home, ".pan/bin/pan");
  await Bun.write(rex, '#!/bin/sh\nshift 4\nexec "$@"\n');
  await Bun.write(pan, '#!/bin/sh\nprintf "%s\\n" "$PAN_HOME" "$@" > "$HOME/call"\n');
  await Bun.$`chmod +x ${rex} ${pan}`;
  const run =
    'import { openTarget } from "./desktop/native.ts"; await openTarget({kind:"rex",cwd:process.cwd(),id:"example"}, process.env.PAN_HOME)';
  await Bun.$`${process.execPath} -e ${run}`
    .cwd(root)
    .env({
      HOME: home,
      PAN_HOME: custom,
      PATH: path.dirname(rex) + ":/usr/bin:/bin",
    })
    .quiet();
  expect(await Bun.file(path.join(home, "call")).text()).toBe(`${custom}\nopen\nexample\n`);
});
