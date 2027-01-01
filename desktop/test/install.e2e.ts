import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Pan } from "../../src/core/pan.ts";
import { serve } from "../../src/server/server.ts";
import { DESKTOP_VERSION, VERSION } from "../../src/shared/version.ts";
import { fakeDrivers, tempHome, testConfig } from "../../test/fake-driver.ts";

const root = path.resolve(import.meta.dir, "../..");
const manifest = pathToFileURL(path.join(root, "versions.json")).href;
const cli = path.join(root, "dist/pan-darwin-arm64");
const cliArchive = cli + ".gz";
const zip = path.join(root, "dist/pan-desktop-darwin-arm64.zip");

async function install(home: string, desktop?: string) {
  const args = desktop ? ["--desktop"] : [];
  return Bun.$`bash ${path.join(root, "install.sh")} ${args}`
    .env({
      PATH: `${home}/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: home,
      PAN_HOME: path.join(home, ".pan"),
      PAN_MANIFEST_URL: manifest,
      PAN_BIN_URL: pathToFileURL(cliArchive).href,
      PAN_DESKTOP_URL: pathToFileURL(desktop ?? zip).href,
    })
    .quiet()
    .nothrow();
}

test("the installer defaults to core and optionally installs desktop", async () => {
  const home = tempHome();
  const app = path.join(home, "Applications/pan.app");
  const metadata = path.join(app, "Contents/Resources/version.json");
  const legacyTui = path.join(home, ".pan/bin/pan-tui");
  await Bun.write(legacyTui, '#!/bin/sh\necho "pan-tui 0.24.5"\n');
  await Bun.$`chmod +x ${legacyTui}`;
  expect((await install(home)).exitCode).toBe(0);
  expect(await Bun.file(metadata).exists()).toBe(false);
  expect(await Bun.file(legacyTui).exists()).toBe(false);
  const first = await install(home, zip);
  expect(first.stderr.toString()).toBe("");
  expect(first.exitCode).toBe(0);
  expect(await Bun.file(metadata).json()).toMatchObject({
    version: DESKTOP_VERSION,
    channel: "stable",
  });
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

test("failed replacement of any component restores both", async () => {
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
  [[ "$arg" == "$HOME/"*/.pan.*/${source} ]] && exit 1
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
    PAN_MANIFEST_URL: manifest,
    PAN_VERSION: "v0.0.1",
    PAN_BIN_URL: "file:///missing-cli",
    PAN_DESKTOP_URL: pathToFileURL(zip).href,
  };
}

test("the installed CLI downloads desktop once, starts the host and opens it from either spelling", async () => {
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
      version: DESKTOP_VERSION,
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

test("a failed desktop repair preserves the previous app and never opens it or starts a host", async () => {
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
  expect(await Bun.file(plist).text()).toContain(DESKTOP_VERSION);
  expect(await Bun.file(path.join(home, "opened")).text()).toContain("PAN_DESKTOP_HOST=studio");
  expect(await Bun.file(path.join(env.PAN_HOME, "daemon.json")).exists()).toBe(false);
}, 15000);

test("desktop ignores project download redirects, uses the published desktop tag and requires a checksum", async () => {
  const home = tempHome();
  const env = await launcher(home);
  const curl = path.join(home, "bin/curl");
  await Bun.write(
    curl,
    `#!/bin/bash
if [[ "$2" == file://* ]]; then exec /usr/bin/curl "$@"; fi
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
  const { desktop } = await Bun.file(path.join(root, "versions.json")).json();
  const url = `https://github.com/panukettu/pan/releases/download/${desktop}/pan-desktop-darwin-arm64.zip`;
  expect(await Bun.file(path.join(home, "downloads")).text()).toBe(`${url}\n${url}.sha256\n`);
  expect(await Bun.file(path.join(home, "opened")).exists()).toBe(false);
});

test("an incompatible local host blocks desktop installation before replacing the app", async () => {
  const home = tempHome();
  const env = await launcher(home);
  const plist = path.join(home, "Applications/pan.app/Contents/Info.plist");
  const previous = JSON.stringify({ CFBundleIdentifier: "dev.pk.pan", CFBundleVersion: "0.0.1" });
  await Bun.write(plist, previous);
  const pan = new Pan({ config: testConfig(env.PAN_HOME), drivers: fakeDrivers().drivers });
  const info = await pan.hostInfo();
  pan.hostInfo = async () => ({ ...info, protocol: 99 });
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
    expect(result.stderr.toString()).toContain("incompatible protocol");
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
    'import { openTarget } from "./desktop/native.ts"; await openTarget({kind:"terminal",terminal:"rex",cwd:process.cwd(),id:"example"}, process.env.PAN_HOME)';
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

test("core serves headlessly and updates installed components without disturbing the daemon", async () => {
  const home = tempHome();
  const bin = path.join(home, "custom bin/pan");
  const env = {
    ...(await launcher(home)),
    PAN_INSTALL_DIR: path.dirname(bin),
    PAN_BIN_URL: pathToFileURL(cliArchive).href,
    PAN_VERSION: "latest",
  };
  await Bun.$`bash ${path.join(root, "install.sh")} --core-only`.env(env).quiet();
  const info = Bun.file(path.join(env.PAN_HOME, "daemon.json"));
  const app = Bun.file(path.join(home, "Applications/pan.app/Contents/Info.plist"));
  const server = Bun.spawn([bin, "serve"], { env, stdout: "ignore", stderr: "pipe" });
  try {
    const until = Date.now() + 5000;
    while (!(await info.exists()) && Date.now() < until) await Bun.sleep(20);
    const before = await info.text();
    const unchanged = await Bun.$`${bin} update`.env(env).quiet();
    expect(unchanged.stdout.toString()).not.toContain("Downloading");
    expect(await app.exists()).toBe(false);
    const original = statSync(bin).ino;
    await Bun.$`${bin} update core`.env(env).quiet();
    expect(statSync(bin).ino).not.toBe(original);
    const call = await Bun.$`${bin} --host=-bad`.env(env).nothrow().quiet();
    expect(call.stderr.toString()).toContain("invalid host alias");
    const clients = { ...env, PAN_BIN_URL: "file:///missing" };
    await Bun.$`${bin} update desktop`.env(clients).quiet();
    expect(await app.exists()).toBe(true);
    await Bun.$`${bin} ls`.env(env).quiet();
    expect(await info.text()).toBe(before);
  } finally {
    server.kill();
    await server.exited;
  }
}, 30000);

test("the packaged TUI starts the daemon and quitting leaves it running", async () => {
  const home = tempHome();
  const env = { ...(await launcher(home)), TERM: "xterm-256color" };
  expect((await install(home)).exitCode).toBe(0);
  const bin = path.join(home, ".pan/bin/pan");
  let output = "";
  const child = Bun.spawn([bin], {
    env,
    timeout: 10000,
    terminal: {
      cols: 120,
      rows: 35,
      data: (_, chunk) => {
        output += new TextDecoder().decode(chunk);
      },
    },
  });
  const info = Bun.file(path.join(env.PAN_HOME, "daemon.json"));
  try {
    const empty = "no sessions — /new claude,codex,agy PROMPT";
    const until = Date.now() + 6000;
    while (
      (!output.includes(empty) || !(await info.exists())) &&
      Date.now() < until &&
      child.exitCode === null
    )
      await Bun.sleep(25);
    expect(output).toContain(empty);
    const address = await info.text();
    child.terminal?.write("q");
    await child.exited;
    expect(child.exitCode).toBe(0);
    expect(await info.text()).toBe(address);
    expect(await Bun.$`${bin} version`.env(env).text()).toContain("host " + VERSION);
  } finally {
    if (child.exitCode === null) child.kill();
    child.terminal?.close();
    if (await info.exists()) await Bun.$`${bin} kill`.env(env).quiet();
  }
}, 20000);

test("a local launch repairs an incompatible signed desktop before opening", async () => {
  const home = tempHome();
  const env = await launcher(home);
  const bin = path.join(home, ".pan/bin/pan");
  const app = path.join(home, "Applications/pan.app");
  const marker = Bun.file(path.join(app, "Contents/Resources/pan-protocol"));
  expect((await install(home, zip)).exitCode).toBe(0);
  const protocol = await marker.text();
  await Bun.write(marker, "99");
  await Bun.$`codesign --force --deep --sign - ${app}`.quiet();
  try {
    await Bun.$`${bin} --desktop`.env(env).quiet();
    expect(await marker.text()).toBe(protocol);
  } finally {
    await Bun.$`${bin} kill`.env(env).quiet();
  }
}, 20000);

test("updates skip foreign apps and respect explicit snapshot pins", async () => {
  const home = tempHome();
  const env = await launcher(home);
  expect((await install(home)).exitCode).toBe(0);
  const bin = path.join(home, ".pan/bin/pan");
  const foreign = Bun.file(path.join(home, "Applications/pan.app/Contents/Info.plist"));
  await Bun.write(foreign, JSON.stringify({ CFBundleIdentifier: "foreign" }));
  const result = await Bun.$`${bin} update`.env(env).quiet().nothrow();
  expect(result.exitCode).toBe(0);
  expect(await foreign.json()).toEqual({ CFBundleIdentifier: "foreign" });
  const curl = path.join(home, "bin/curl");
  await Bun.write(curl, '#!/bin/bash\necho "$2" > "$HOME/url"\nexit 22\n');
  await Bun.$`chmod +x ${curl}`;
  const { PAN_MANIFEST_URL: _manifest, ...pin } = env;
  const failed = await Bun.$`${bin} update core`.env(pin).quiet().nothrow();
  expect((await Bun.file(path.join(home, "url")).text()).trim()).toEndWith(
    "/download/v0.0.1/versions.json",
  );
  expect(failed.stderr.toString()).toContain("manifest");
}, 15000);

test("component suffixes stay in download URLs but not binary or app versions", async () => {
  const home = tempHome();
  const pins = path.join(home, "pins.json");
  const tags = {
    core: `v${VERSION}-core`,
    desktop: `v${DESKTOP_VERSION}-desktop`,
  };
  await Bun.write(pins, JSON.stringify(tags));
  const curl = path.join(home, "bin/curl");
  await Bun.write(
    curl,
    `#!/bin/bash
case "$2" in
  file://*) exec /usr/bin/curl "$@" ;;
  */${tags.core}/pan-darwin-arm64.gz*|*/${tags.desktop}/pan-desktop-darwin-arm64.zip*)
    cp "$DIST/\${2##*/}" "$4" ;;
  *) exit 22 ;;
esac
`,
  );
  await Bun.$`chmod +x ${curl}`;
  const env = {
    PATH: home + "/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: home,
    PAN_HOME: home + "/.pan",
    DIST: path.dirname(cli),
    PAN_MANIFEST_URL: pathToFileURL(pins).href,
  };
  await Bun.$`bash ${path.join(root, "install.sh")} --desktop`.env(env).quiet();
  const bin = path.join(home, ".pan/bin/pan");
  expect((await Bun.$`${bin} update`.env(env).text()).trim()).toBe("pan is up to date.");
  await Bun.write(pins, JSON.stringify({ ...tags, core: tags.desktop }));
  const failed = await Bun.$`${bin} update core`.env(env).quiet().nothrow();
  expect(failed.stderr.toString()).toContain("Invalid core release tag");
}, 20000);

test("up-to-date update cleans legacy pan-tui, spares foreign files, and rejects split manifests", async () => {
  const home = tempHome();
  const env = await launcher(home);
  expect((await install(home)).exitCode).toBe(0);
  const bin = path.join(home, ".pan/bin/pan");
  const legacy = path.join(home, ".pan/bin/pan-tui");

  await Bun.write(legacy, '#!/bin/sh\necho "pan-tui 0.24.5"\n');
  await Bun.$`chmod +x ${legacy}`;
  expect((await Bun.$`${bin} update`.env(env).text()).trim()).toBe("pan is up to date.");
  expect(await Bun.file(legacy).exists()).toBe(false);

  await Bun.write(legacy, '#!/bin/sh\necho "unrelated tool"\n');
  await Bun.$`chmod +x ${legacy}`;
  expect((await install(home)).exitCode).toBe(0);
  expect(await Bun.file(legacy).exists()).toBe(true);
  await Bun.file(legacy).delete();

  await Bun.$`mkdir -p ${legacy}`;
  expect((await install(home)).exitCode).toBe(0);

  const split = path.join(home, "split.json");
  await Bun.write(
    split,
    JSON.stringify({ core: "v0.24.3", tui: "v0.24.5-tui", desktop: "v0.24.3" }),
  );
  const pinned = await Bun.$`bash ${path.join(root, "install.sh")}`
    .env({ ...env, PAN_MANIFEST_URL: pathToFileURL(split).href })
    .quiet()
    .nothrow();
  expect(pinned.exitCode).not.toBe(0);
  expect(pinned.stderr.toString()).toContain("split");
}, 20000);
