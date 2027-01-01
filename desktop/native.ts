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

const terminalScript = `on run args
tell application "Terminal"
activate
do script (item 1 of args)
end tell
end run`;

const iTermScript = `on run args
tell application "iTerm"
activate
create window with default profile command (item 1 of args)
end tell
end run`;

function executable(home: string, name: string) {
  const directories = [
    process.env["PATH"],
    path.join(home, "bin"),
    path.join(homedir(), ".pan/bin"),
    path.join(homedir(), ".local/bin"),
    path.join(homedir(), ".bun/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin",
    "/Applications/kitty.app/Contents/MacOS",
    "/Applications/WezTerm.app/Contents/MacOS",
    "/Applications/Alacritty.app/Contents/MacOS",
    path.join(
      homedir(),
      "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS",
    ),
  ];
  return Bun.which(name, { PATH: directories.filter(Boolean).join(":") });
}

function shellCommand(cwd: string, argv: string[]) {
  return `cd -- ${quote(cwd)} && ${argv.map(quote).join(" ")}`;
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

function unquote(token: string) {
  if (token.startsWith("'")) {
    return token.slice(1, -1);
  }
  if (token.startsWith('"')) {
    return token.slice(1, -1).replaceAll(/\\(?<escaped>["\\$`])/gu, "$<escaped>");
  }
  return token.startsWith("\\") ? token.slice(1) : token;
}

function splitArgs(value: string) {
  const part = /\s+|'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s"'\\]+/uy;
  const args: [string, ...string[]] = [""];
  while (part.lastIndex < value.length) {
    const token = part.exec(value)?.[0];
    if (!token) {
      throw new Error("invalid command");
    }
    if (token.trim()) {
      args[args.length - 1] += unquote(token);
    } else {
      args.push("");
    }
  }
  if (!args[0]) {
    throw new Error("invalid command");
  }
  return args;
}

type Resolve = (name: string) => string | null;

interface Launch {
  args: string[];
  foreground?: boolean;
}

const STARTUP_MS = 150;

function expandTemplate(tokens: string[], cwd: string, argv: string[]) {
  const hasCwd = tokens.some((token) => token.includes("{cwd}"));
  const cmd = hasCwd ? argv.map(quote).join(" ") : shellCommand(cwd, argv);
  return tokens.flatMap((token) => {
    if (token === "{args}") {
      return argv;
    }
    return token.replaceAll(/\{(?:cwd|cmd)\}/gu, (key) => (key === "{cwd}" ? cwd : cmd));
  });
}

function resolveBinary(token: string, resolve: Resolve, name = token) {
  return token.includes("/") ? token : (resolve(name) ?? name);
}

function terminalCli(bin: string, args: string[]): Launch {
  const quick =
    bin === "/usr/bin/open" ||
    bin === "/usr/bin/osascript" ||
    path.basename(bin).toLowerCase() === "rex";
  return { args: [bin, ...args], foreground: !quick };
}

function customTerminal(tokens: string[], cwd: string, argv: string[], resolve: Resolve): Launch {
  const template = tokens.some((token) => token === "{args}" || /\{(?:cwd|cmd)\}/u.test(token));
  const [bin, ...args] = template ? expandTemplate(tokens, cwd, argv) : tokens;
  if (!bin) {
    throw new Error("invalid terminal command");
  }
  if (!template && !args.length && /\.app$/iu.test(bin)) {
    const script = 'cd -- "$1" && shift && exec "$@"';
    const shell = ["/bin/sh", "-c", script, "sh", cwd, ...argv];
    return { args: ["/usr/bin/open", "-na", bin, "--args", "-e", ...shell] };
  }
  return terminalCli(resolveBinary(bin, resolve), template ? args : [...args, ...argv]);
}

function presetFlags(name: string, cwd: string) {
  switch (name) {
    case "rex": {
      return ["new", "--cwd", cwd, "--"];
    }
    case "kitty": {
      return ["--directory", cwd, "--"];
    }
    case "wezterm": {
      return ["start", "--cwd", cwd, "--"];
    }
    case "alacritty": {
      return ["--working-directory", cwd, "-e"];
    }
    default: {
      return null;
    }
  }
}

const scripts = new Map([
  ["terminal", terminalScript],
  ["iterm", iTermScript],
  ["iterm2", iTermScript],
]);

function presetCommand(token: string, cwd: string, argv: string[], resolve: Resolve) {
  const name = path
    .basename(token)
    .toLowerCase()
    .replace(/\.app$/u, "");
  const script = scripts.get(name);
  if (script) {
    return { args: ["/usr/bin/osascript", "-e", script, "--", shellCommand(cwd, argv)] };
  }
  const bundle = /\.app$/iu.test(token);
  if (name === "ghostty" && (bundle || !token.includes("/"))) {
    return {
      args: [
        "/usr/bin/open",
        "-na",
        bundle ? token : "Ghostty.app",
        "--args",
        `--working-directory=${cwd}`,
        "-e",
        ...argv,
      ],
    };
  }
  const flags = presetFlags(name, cwd);
  if (!flags) {
    return null;
  }
  const bin = bundle
    ? path.join(token, "Contents/MacOS", name)
    : resolveBinary(token, resolve, name);
  return terminalCli(bin, [...flags, ...argv]);
}

export function terminalCommand(
  spec: string,
  cwd: string,
  argv: string[],
  resolve: Resolve,
): Launch {
  const tokens = splitArgs(spec.trim() || "Terminal");
  const preset = tokens.length === 1 && presetCommand(tokens[0], cwd, argv, resolve);
  return preset || customTerminal(tokens, cwd, argv, resolve);
}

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
  terminalSpec = "",
): Launch {
  const editor = env["VISUAL"]?.trim() || env["EDITOR"]?.trim();
  if (!editor) {
    return { args: guiEditor(cwd, resolve) };
  }
  const [bin, ...args] = splitArgs(editor);
  const argv = [resolveBinary(bin, resolve), ...args, cwd];
  if (usesTerminal(bin, args)) {
    return terminalCommand(terminalSpec, cwd, argv, resolve);
  }
  return { args: argv };
}

function command(target: OpenTarget, home: string) {
  const { kind, cwd, id, terminal = "" } = target;
  const resolve = executable.bind(null, home);
  if (kind === "editor") {
    return editorCommand(cwd, process.env, resolve, terminal);
  }
  const pan = resolve("pan") ?? "pan";
  const env = [`PAN_HOME=${home}`];
  if (process.env["PAN_PORT"]) {
    env.push(`PAN_PORT=${process.env["PAN_PORT"]}`);
  }
  const open = ["/usr/bin/env", ...env, pan, "open", id];
  return terminalCommand(terminal, cwd, open, resolve);
}

export async function openTarget(target: OpenTarget, home: string) {
  await launch(command(target, home), `could not open ${target.kind}`, target.cwd);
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
  const code = executable(home, "code") ?? "code";
  const args = file === location ? [code, file] : [code, "--goto", location];
  await launch({ args }, "could not open VS Code");
}

function spawn({ args, foreground = false }: Launch, message: string, cwd?: string) {
  try {
    return Bun.spawn(args, {
      cwd: cwd || undefined,
      stdin: "ignore",
      stdout: "ignore",
      detached: foreground,
      stderr: foreground ? "ignore" : "pipe",
    });
  } catch (error) {
    throw new Error(message, { cause: error });
  }
}

async function launch(plan: Launch, message: string, cwd?: string) {
  const child = spawn(plan, message, cwd);
  if (plan.foreground) {
    child.unref();
    const code = await Promise.race([child.exited, Bun.sleep(STARTUP_MS)]);
    if (code) {
      throw new Error(`${message} · exited with code ${code}`);
    }
    return;
  }
  const errors = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) {
    throw new Error([message, errors.trim()].filter(Boolean).join(" · "));
  }
}
