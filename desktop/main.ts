import { homedir } from "node:os";
import path from "node:path";

import { ApplicationMenu, BrowserView, BrowserWindow, Utils } from "electrobun/main";

import { connect, type DaemonInfo, type PanClient, type Profile } from "../src/client/client.ts";
import { wire } from "../src/shared/wire.ts";
import { type Bridge, webLink } from "./bridge.ts";
import { keyStore } from "./keyfile.ts";
import { isCommand } from "./keys.ts";

const home = process.env["PAN_HOME"] ?? path.join(homedir(), ".pan");
const keys = keyStore(home);
let client: PanClient | null = null;
function current() {
  if (!client) {
    throw new Error("pan is offline");
  }
  return client;
}

async function daemon() {
  try {
    return wire<DaemonInfo>(await Bun.file(path.join(home, "daemon.json")).json());
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error("run pan serve", { cause: error });
    }
    throw new Error("cannot read daemon.json", { cause: error });
  }
}

async function token(port: number) {
  const info = await daemon();
  if (port !== info.port) {
    throw new Error("pan changed ports");
  }
  return info.token;
}

let opening: Promise<Profile[]> | undefined;
async function profiles() {
  if (opening) {
    return opening;
  }
  opening = openClient();
  try {
    return await opening;
  } finally {
    opening = undefined;
  }
}

async function openClient() {
  client?.close();
  client = null;
  const { port } = await daemon();
  const connected = await connect(`ws://127.0.0.1:${port}/ws`, { token: async () => token(port) });
  try {
    const available = await connected.profiles();
    connected.subscribe((event) => rpc.send.event(event));
    client = connected;
    return available;
  } catch (error) {
    connected.close();
    throw error;
  }
}

async function folder(startingFolder: string) {
  const paths = await Utils.openFileDialog({
    startingFolder,
    canChooseFiles: false,
    canChooseDirectory: true,
    allowsMultipleSelection: false,
  });
  return paths[0] || startingFolder;
}

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-C", cwd, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const output = await new Response(child.stdout).text();
  return (await child.exited) === 0 ? output.trim() : undefined;
}

async function branch(cwd: string) {
  try {
    const name = await git(cwd, "branch", "--show-current");
    if (name === "") {
      return (await git(cwd, "rev-parse", "--short", "HEAD")) ?? "";
    }
    return name ?? "";
  } catch {
    return "";
  }
}

const rpc = BrowserView.defineRPC<Bridge>({
  handlers: {
    messages: {
      openLink: (url) => {
        if (webLink(url)) {
          Utils.openExternal(url);
        }
      },
    },
    requests: {
      profiles,
      readKeys: keys.read,
      saveKeys: keys.save,
      folder,
      branch,
      project: () => process.env["PAN_PROJECT"] ?? homedir(),
      sessions: async (query) => current().sessions(query),
      detail: async (id) => current().detail(id),
      start: async (request) => current().start(request),
      send: async (request) => current().send(request),
      answer: async (request) => current().answer(request),
      interrupt: async (id) => current().interrupt(id),
    },
  },
});

ApplicationMenu.setApplicationMenu([
  {
    label: "pan",
    submenu: [
      { label: "settings…", action: "settings.open" },
      { label: "keybindings…", action: "settings.keybindings" },
      { type: "separator" },
      { label: "hide pan", role: "hide", accelerator: "Cmd+H" },
      { label: "hide others", role: "hideOthers", accelerator: "Alt+Cmd+H" },
      { label: "show all", role: "showAll" },
      { label: "quit pan", role: "quit", accelerator: "Cmd+Q" },
    ],
  },
  {
    label: "edit",
    submenu: [
      { role: "undo", label: "undo", accelerator: "Cmd+Z" },
      { role: "redo", label: "redo", accelerator: "Cmd+Shift+Z" },
      { role: "cut", label: "cut", accelerator: "Cmd+X" },
      { role: "copy", label: "copy", accelerator: "Cmd+C" },
      { role: "paste", label: "paste", accelerator: "Cmd+V" },
      { role: "selectAll", label: "select all", accelerator: "Cmd+A" },
    ],
  },
  {
    label: "view",
    submenu: [
      { label: "command palette…", action: "palette.commands" },
      { label: "switch session…", action: "session.switch" },
      { label: "toggle sidebar", action: "view.toggleSidebar" },
      { label: "choose theme…", action: "settings.theme" },
    ],
  },
  {
    label: "window",
    submenu: [
      { label: "close", role: "close", accelerator: "Cmd+W" },
      { label: "minimize", role: "minimize", accelerator: "Cmd+M" },
      { label: "zoom", role: "zoom" },
      { label: "toggle full screen", role: "toggleFullScreen", accelerator: "Ctrl+Cmd+F" },
    ],
  },
]);

ApplicationMenu.on("application-menu-clicked", (event) => {
  const { action } = wire<{ data: { action: string } }>(event).data;
  if (isCommand(action)) {
    rpc.send.command(action);
  }
});

const url = "views://desk/index.html";
export const window = new BrowserWindow({
  title: "pan",
  titleBarStyle: "hiddenInset",
  frame: { width: 1180, height: 780 },
  url,
  rpc,
});
window.webview.setNavigationRules(["^*", url]);
window.on("close", () => client?.close());
