import { expect, test } from "bun:test";

import { tempHome } from "../../test/fake-driver.ts";
import { until } from "../../test/fakes/harness.ts";
import { editorCommand, openTarget, terminalCommand } from "../native.ts";

const cwd = "/tmp/pan's garden";

function find(name: string) {
  return ["cursor", "zed", "vim", "emacs", "rex", "kitty", "term"].includes(name)
    ? "/bin/" + name
    : null;
}

test("VISUAL takes precedence, preserving quoted arguments and folder as separate arguments", () => {
  const env = { VISUAL: 'cursor --profile "My workspace" --wait', EDITOR: "vim" };
  expect(editorCommand(cwd, env, find).args).toEqual([
    "/bin/cursor",
    "--profile",
    "My workspace",
    "--wait",
    cwd,
  ]);
  expect(editorCommand(cwd, { EDITOR: '"/Apps/My Editor" -n' }, find).args).toEqual([
    "/Apps/My Editor",
    "-n",
    cwd,
  ]);
});

test("only terminal editors use Terminal and the folder stays quoted", () => {
  for (const EDITOR of ["vim -f", "/usr/bin/nano", "emacs -nw"]) {
    const argv = editorCommand(cwd, { EDITOR }, find).args;
    expect(argv[0]).toBe("/usr/bin/osascript");
    expect(argv.at(-1)).toEndWith(String.raw`'/tmp/pan'\''s garden'`);
  }
  expect(editorCommand(cwd, { EDITOR: "emacs" }, find).args).toEqual(["/bin/emacs", cwd]);
});

test("without an editor preference the first available GUI editor opens directly", () => {
  expect(editorCommand(cwd, {}, find).args).toEqual(["/bin/cursor", cwd]);
  expect(() => editorCommand(cwd, {}, () => null)).toThrow(
    "no editor found · set VISUAL or EDITOR",
  );
});

test("openTarget launches a configured GUI editor from PAN_HOME/bin", async () => {
  const home = tempHome();
  const project = tempHome("pan's garden ");
  const bin = home + "/bin/desktop-editor";
  await Bun.write(bin, '#!/bin/sh\nprintf "%s\\n" "$@" > "$PAN_HOME/call"\n');
  await Bun.$`chmod +x ${bin}`;
  const run =
    'import { openTarget } from "./desktop/native.ts"; await openTarget({kind:"editor",cwd:process.env.PROJECT,id:""}, process.env.PAN_HOME)';
  await Bun.$`${process.execPath} -e ${run}`
    .cwd(import.meta.dir + "/../..")
    .env({
      PAN_HOME: home,
      PROJECT: project,
      VISUAL: "desktop-editor --new",
      PATH: "/usr/bin:/bin",
    })
    .quiet();
  expect(await Bun.file(home + "/call").text()).toBe("--new\n" + project + "\n");
});

const argv = ["pan", "open", "a b"];
const quoted = "'pan' 'open' 'a b'";
const line = String.raw`cd -- '/tmp/pan'\''s garden' && ${quoted}`;

test("blank and explicit Terminal settings run the quoted command in the project", () => {
  for (const spec of ["", "  ", "Terminal.app"]) {
    expect(terminalCommand(spec, cwd, argv, find).args).toEqual([
      "/usr/bin/osascript",
      "-e",
      expect.stringContaining('tell application "Terminal"'),
      "--",
      line,
    ]);
  }
});

test("iTerm and iTerm2 launch a new window with the same quoted command", () => {
  for (const spec of ["iTerm", "/Applications/iTerm2.app"]) {
    const args = terminalCommand(spec, cwd, argv, find).args;
    expect(args[2]).toContain('tell application "iTerm"');
    expect(args[2]).toContain("create window with default profile command");
    expect(args.at(-1)).toBe(line);
  }
});

test("Ghostty uses its app name or the supplied bundle path", () => {
  const bundle = "/Applications/Other Apps/Ghostty.app";
  const quotedBundle = `"${bundle}"`;
  for (const spec of [" gHoStTy ", "Ghostty.app", quotedBundle]) {
    expect(terminalCommand(spec, cwd, argv, find).args).toEqual([
      "/usr/bin/open",
      "-na",
      spec === quotedBundle ? bundle : "Ghostty.app",
      "--args",
      "--working-directory=" + cwd,
      "-e",
      ...argv,
    ]);
  }
});

test("a preset bundle passed to a wrapper stays an argument", () => {
  expect(terminalCommand("mywrapper /Applications/Ghostty.app", cwd, argv, find).args).toEqual([
    "mywrapper",
    "/Applications/Ghostty.app",
    ...argv,
  ]);
});

test("terminal presets pass the working directory and command as distinct arguments", () => {
  expect(terminalCommand("Rex", cwd, argv, find).args).toEqual([
    "/bin/rex",
    "new",
    "--cwd",
    cwd,
    "--",
    ...argv,
  ]);
  expect(terminalCommand("Kitty", cwd, argv, find).args).toEqual([
    "/bin/kitty",
    "--directory",
    cwd,
    "--",
    ...argv,
  ]);
  expect(terminalCommand("WezTerm", cwd, argv, find).args).toEqual([
    "wezterm",
    "start",
    "--cwd",
    cwd,
    "--",
    ...argv,
  ]);
  expect(terminalCommand("Alacritty", cwd, argv, find).args).toEqual([
    "alacritty",
    "--working-directory",
    cwd,
    "-e",
    ...argv,
  ]);
});

test("custom app bundles receive a shell with the directory and arguments passed literally", () => {
  expect(terminalCommand('"/Apps/My Term.APP"', cwd, argv, find).args).toEqual([
    "/usr/bin/open",
    "-na",
    "/Apps/My Term.APP",
    "--args",
    "-e",
    "/bin/sh",
    "-c",
    'cd -- "$1" && shift && exec "$@"',
    "sh",
    cwd,
    ...argv,
  ]);
});

test("terminal templates splice arguments or quote a command with an optional directory", () => {
  expect(terminalCommand("term --dir={cwd} {args} --wait", cwd, argv, find).args).toEqual([
    "/bin/term",
    "--dir=" + cwd,
    ...argv,
    "--wait",
  ]);
  expect(terminalCommand("term {cwd} --run={cmd}", cwd, argv, find).args).toEqual([
    "/bin/term",
    cwd,
    "--run=" + quoted,
  ]);
  expect(terminalCommand("term -c {cmd}", cwd, argv, find).args).toEqual(["/bin/term", "-c", line]);
});

test("terminal editors use the configured terminal while GUI editors still open directly", () => {
  expect(editorCommand(cwd, { EDITOR: "vim -f" }, find, "Kitty").args).toEqual([
    "/bin/kitty",
    "--directory",
    cwd,
    "--",
    "/bin/vim",
    "-f",
    cwd,
  ]);
  expect(editorCommand(cwd, { EDITOR: "zed" }, find, "Kitty").args).toEqual(["/bin/zed", cwd]);
});

async function terminalOutput(path: string) {
  await until(() => Bun.file(path).size > 0, 2000);
  return (await Bun.file(path).text()).trim();
}

test("a custom terminal CLI runs in the project with its flags before the session command", async () => {
  const home = tempHome();
  const project = tempHome();
  const bin = home + "/bin/desktop-terminal";
  await Bun.write(bin, '#!/bin/sh\nprintf "%s\\n" "$@" > call\n');
  await Bun.$`chmod +x ${bin}`;
  const terminal = 'desktop-terminal --profile "My workspace"';
  await openTarget({ kind: "terminal", cwd: project, id: "example", terminal }, home);
  const args = (await terminalOutput(project + "/call")).split("\n");
  expect(args.slice(0, 4)).toEqual([
    "--profile",
    "My workspace",
    "/usr/bin/env",
    "PAN_HOME=" + home,
  ]);
  expect(args.slice(-2)).toEqual(["open", "example"]);
});

test("terminal presets honor explicit executable and bundle paths", () => {
  for (const name of ["rex", "kitty", "wezterm", "alacritty"]) {
    const bin = "/custom/bin/" + name;
    const bundle = "/Users/me/Applications/" + name + ".app";
    expect(terminalCommand(bin, cwd, argv, find).args[0]).toBe(bin);
    expect(terminalCommand(bundle, cwd, argv, find).args[0]).toBe(
      bundle + "/Contents/MacOS/" + name,
    );
  }
  const ghostty = "/opt/homebrew/bin/ghostty";
  expect(terminalCommand(ghostty, cwd, argv, find).args).toEqual([ghostty, ...argv]);
});

test("embedded {args} is literal and the session command is still appended", () => {
  expect(terminalCommand("term --label={args}", cwd, argv, find).args).toEqual([
    "/bin/term",
    "--label={args}",
    ...argv,
  ]);
});

test("opening a foreground terminal returns while its window is still running", async () => {
  const home = tempHome();
  const script = home + "/terminal";
  await Bun.write(script, "echo $$ > pid\nexec sleep 3\n");
  const terminal = `/bin/sh "${script}"`;
  const start = performance.now();
  await openTarget({ kind: "terminal", cwd: home, id: "example", terminal }, home);
  const elapsed = performance.now() - start;
  const pid = Number(await terminalOutput(home + "/pid"));
  process.kill(pid, 0);
  try {
    expect(elapsed).toBeLessThan(1000);
  } finally {
    process.kill(pid);
  }
});

test("an immediate terminal failure is reported", async () => {
  const home = tempHome();
  const terminal = "/bin/sh -c 'exit 9'";
  const opening = openTarget({ kind: "terminal", cwd: home, id: "example", terminal }, home);
  await expect(opening).rejects.toThrow("could not open terminal");
});
