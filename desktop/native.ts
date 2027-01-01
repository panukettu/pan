import { homedir } from "node:os";
import path from "node:path";

import { imageType } from "../src/shared/images.ts";
import { sourceLocation, type Attachment, type OpenTarget } from "./bridge.ts";

export const resources = path.resolve(path.dirname(process.execPath), "../Resources");
export const nativeLibrary = path.join(resources, "libpan-native.dylib");

const formats = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

/** An image's format by its data URL's type, or by its name where the webview gave no image type. */
function imageFormat(header: string, name: string) {
  return formats.get(header.slice(5).split(";")[0] ?? "") ?? formats.get(imageType(name) ?? "");
}

function attachmentData({ data, kind, name }: Attachment) {
  const [header = "", body] = data.split(",");
  const format = imageFormat(header, name);
  if (!header.endsWith(";base64") || body === undefined || (kind === "image" && !format)) {
    throw new Error("unsupported attachment");
  }
  return { body, format };
}

export async function saveAttachment(home: string, input: Attachment) {
  const { name, kind } = input;
  const { body, format } = attachmentData(input);
  const base = path
    .parse(name)
    .name.replace(/[^\p{L}\d_-]/gu, "_")
    .slice(0, 70);
  const ext =
    kind === "image"
      ? `.${format}`
      : path
          .extname(name)
          .replaceAll(/[^.\w]/gu, "")
          .slice(0, 20);
  const target = path.join(
    home,
    "desktop",
    "attachments",
    crypto.randomUUID(),
    `${base || "file"}${ext}`,
  );
  await Bun.write(target, Buffer.from(body, "base64"), { createPath: true, mode: 0o600 });
  return target;
}

function quote(arg: string) {
  return `'${arg.replaceAll("'", String.raw`'\''`)}'`;
}

const script = `on run args
tell application "Terminal"
activate
do script (item 1 of args)
end tell
end run`;

function executable(name: string, home: string) {
  const directories = [
    process.env["PATH"],
    path.join(home, "bin"),
    path.join(homedir(), ".pan/bin"),
    path.join(homedir(), ".local/bin"),
    path.join(homedir(), ".bun/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin",
    path.join(
      homedir(),
      "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS",
    ),
  ];
  return Bun.which(name, { PATH: directories.filter(Boolean).join(":") });
}

function terminal(cwd: string, argv: string[]) {
  const line = `cd -- ${quote(cwd)} && ${argv.map(quote).join(" ")}`;
  return ["/usr/bin/osascript", "-e", script, "--", line];
}

const terminalEditors = new Set([
  "vi",
  "vim",
  "nvim",
  "nano",
  "hx",
  "helix",
  "micro",
  "pico",
  "joe",
  "kak",
]);

function editorPart(token: string) {
  if (token.startsWith("'")) {
    return token.slice(1, -1);
  }
  if (token.startsWith('"')) {
    return token.slice(1, -1).replaceAll(/\\(?<escaped>["\\$`])/gu, "$<escaped>");
  }
  return token.startsWith("\\") ? token.slice(1) : token;
}

function editorArgs(value: string) {
  const part = /\s+|'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s"'\\]+/uy;
  const args = [""];
  while (part.lastIndex < value.length) {
    const token = part.exec(value)?.[0];
    if (!token) {
      throw new Error("invalid editor command");
    }
    if (token.trim()) {
      args[args.length - 1] += editorPart(token);
    } else {
      args.push("");
    }
  }
  return args;
}

type Resolve = (name: string) => string | null;

function guiEditor(cwd: string, resolve: Resolve) {
  for (const name of ["code", "cursor", "zed", "codium"]) {
    const bin = resolve(name);
    if (bin) {
      return [bin, cwd];
    }
  }
  throw new Error("no editor found · set VISUAL or EDITOR");
}

function usesTerminal(bin: string, args: string[]) {
  const name = path.basename(bin);
  return terminalEditors.has(name) || (name === "emacs" && args.includes("-nw"));
}

export function editorCommand(
  cwd: string,
  env: Record<string, string | undefined>,
  resolve: Resolve,
) {
  const editor = env["VISUAL"]?.trim() || env["EDITOR"]?.trim();
  if (!editor) {
    return guiEditor(cwd, resolve);
  }
  const [bin, ...args] = editorArgs(editor);
  if (!bin) {
    throw new Error("invalid editor command");
  }
  const argv = [resolve(bin) ?? bin, ...args, cwd];
  if (usesTerminal(bin, args)) {
    return terminal(cwd, argv);
  }
  return argv;
}

function command(target: OpenTarget, home: string) {
  const { kind, cwd, id } = target;
  if (kind === "editor") {
    return editorCommand(cwd, process.env, (name) => executable(name, home));
  }
  const pan = executable("pan", home) ?? "pan";
  const env = [`PAN_HOME=${home}`];
  if (process.env["PAN_PORT"]) {
    env.push(`PAN_PORT=${process.env["PAN_PORT"]}`);
  }
  const open = ["/usr/bin/env", ...env, pan, "open", id];
  if (kind === "rex") {
    return [executable("rex", home) ?? "rex", "new", "--cwd", cwd, "--", ...open];
  }
  return terminal(cwd, open);
}

export async function openTarget(target: OpenTarget, home: string) {
  await launch(command(target, home), `could not open ${target.kind}`);
}

export async function openSource(href: string, home: string) {
  const location = sourceLocation(href);
  if (!location) {
    throw new Error("invalid file link");
  }
  const file = location.replace(/(?::\d+){1,2}$/u, "");
  if (!(await Bun.file(file).exists())) {
    throw new Error(`file not found · ${file}`);
  }
  const code = executable("code", home) ?? "code";
  const args = file === location ? [code, file] : [code, "--goto", location];
  await launch(args, "could not open VS Code");
}

async function launch(args: string[], message: string) {
  let child;
  try {
    child = Bun.spawn(args, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  const errors = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) {
    throw new Error([message, errors.trim()].filter(Boolean).join(" · "));
  }
}
