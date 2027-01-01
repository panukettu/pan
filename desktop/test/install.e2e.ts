import { expect, test } from "bun:test";

import { $ } from "bun";

import { tempHome } from "../../test/fake-driver.ts";

const script = import.meta.dir + "/../../install.sh";

/** A release whose CLI only prints its version and whose signed app only carries its metadata. */
async function release(dir: string, version: string) {
  const app = dir + "/pan.app/Contents";
  const plist = { CFBundleIdentifier: "dev.pk.pan", CFBundleVersion: version };
  await Bun.write(
    app + "/Info.plist",
    JSON.stringify({ ...plist, CFBundleExecutable: "launcher" }),
  );
  await Bun.write(app + "/Resources/version.json", JSON.stringify({ version, channel: "stable" }));
  await Bun.write(app + "/Resources/pan-protocol", "1");
  await Bun.write(dir + "/versions.json", `{"core":"v${version}","desktop":"v${version}"}`);
  await Bun.write(dir + "/pan-darwin-arm64", `#!/bin/sh\necho "pan ${version}"\n`);
  await $`mkdir pan.app/Contents/MacOS && cp /usr/bin/true pan.app/Contents/MacOS/launcher
    plutil -convert xml1 pan.app/Contents/Info.plist
    codesign --force --sign - pan.app
    ditto -c -k --keepParent --norsrc pan.app pan-desktop-darwin-arm64.zip
    gzip pan-darwin-arm64`
    .cwd(dir)
    .quiet();
  for (const file of ["pan-desktop-darwin-arm64.zip", "pan-darwin-arm64.gz"])
    await $`shasum -a 256 ${file} > ${file}.sha256`.cwd(dir);
  return dir;
}

async function install(home: string, from: string) {
  const env = {
    HOME: home,
    PATH: home + "/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    PAN_MANIFEST_URL: `file://${from}/versions.json`,
    PAN_BIN_URL: `file://${from}/pan-darwin-arm64.gz`,
    PAN_DESKTOP_URL: `file://${from}/pan-desktop-darwin-arm64.zip`,
  };
  const run = await $`bash ${script} --desktop`.env(env).quiet().nothrow();
  const cli = await Bun.file(home + "/.pan/bin/pan").text();
  const app = await Bun.file(home + "/Applications/pan.app/Contents/Resources/version.json").json();
  const result = run.exitCode === 0 ? "installed" : "kept";
  return `${result} ${/\d+\.\d+\.\d+/.exec(cli)?.[0]} ${app.version}`;
}

test("an update installs the CLI and app together, and a bad download or failed swap keeps both", async () => {
  const home = tempHome();
  const old = await release(tempHome(), "1.0.0");
  const next = await release(tempHome(), "2.0.0");
  expect(await install(home, old)).toBe("installed 1.0.0 1.0.0");
  const mv = Bun.file(home + "/bin/mv");
  await mv.write('#!/bin/bash\n[[ "$*" == *pan-darwin* ]] && exit 1\nexec /bin/mv "$@"\n');
  await $`chmod +x ${mv.name}`;
  expect(await install(home, next)).toBe("kept 1.0.0 1.0.0");
  await mv.delete();
  expect(await install(home, next)).toBe("installed 2.0.0 2.0.0");
  await Bun.write(old + "/pan-desktop-darwin-arm64.zip.sha256", "wrong");
  expect(await install(home, old)).toBe("kept 2.0.0 2.0.0");
}, 20_000);
