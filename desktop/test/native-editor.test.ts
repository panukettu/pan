import { expect, test } from "bun:test";

import { tempHome } from "../../test/fake-driver.ts";
import { editorCommand } from "../native.ts";

const cwd = "/tmp/pan's garden";

function find(name: string) {
  return ["cursor", "zed", "vim", "emacs"].includes(name) ? "/bin/" + name : null;
}

test("VISUAL takes precedence, preserving quoted arguments and folder as separate arguments", () => {
  const env = { VISUAL: 'cursor --profile "My workspace" --wait', EDITOR: "vim" };
  expect(editorCommand(cwd, env, find)).toEqual([
    "/bin/cursor",
    "--profile",
    "My workspace",
    "--wait",
    cwd,
  ]);
  expect(editorCommand(cwd, { EDITOR: '"/Apps/My Editor" -n' }, find)).toEqual([
    "/Apps/My Editor",
    "-n",
    cwd,
  ]);
});

test("only terminal editors use Terminal and the folder stays quoted", () => {
  for (const EDITOR of ["vim -f", "/usr/bin/nano", "emacs -nw"]) {
    const argv = editorCommand(cwd, { EDITOR }, find);
    expect(argv[0]).toBe("/usr/bin/osascript");
    expect(argv.at(-1)).toEndWith(String.raw`'/tmp/pan'\''s garden'`);
  }
  expect(editorCommand(cwd, { EDITOR: "emacs" }, find)).toEqual(["/bin/emacs", cwd]);
});

test("without an editor preference the first available GUI editor opens directly", () => {
  expect(editorCommand(cwd, {}, find)).toEqual(["/bin/cursor", cwd]);
  expect(() => editorCommand(cwd, {}, () => null)).toThrow(
    "no editor found · set VISUAL or EDITOR",
  );
});

test("openTarget launches a configured GUI editor from PAN_HOME/bin", async () => {
  const home = tempHome();
  const bin = home + "/bin/desktop-editor";
  await Bun.write(bin, '#!/bin/sh\nprintf "%s\\n" "$@" > "$PAN_HOME/call"\n');
  await Bun.$`chmod +x ${bin}`;
  const run =
    'import { openTarget } from "./desktop/native.ts"; await openTarget({kind:"editor",cwd:process.env.PROJECT,id:""}, process.env.PAN_HOME)';
  await Bun.$`${process.execPath} -e ${run}`
    .cwd(import.meta.dir + "/../..")
    .env({ PAN_HOME: home, PROJECT: cwd, VISUAL: "desktop-editor --new", PATH: "/usr/bin:/bin" })
    .quiet();
  expect(await Bun.file(home + "/call").text()).toBe("--new\n" + cwd + "\n");
});
