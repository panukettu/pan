import { homedir } from "node:os";
import path from "node:path";

import Electrobun, { ApplicationMenu, BrowserView, BrowserWindow, Utils } from "electrobun/main";

import {
  wsUrl,
  type HostSettings,
  type AskRequest,
  type ShellRequest,
  connect,
  type DaemonInfo,
  type PanClient,
  type Profile,
} from "../src/client/client.ts";
import { saveConfig } from "../src/native/preferences.ts";
import { connectRemote } from "../src/native/remote.ts";
import { wire } from "../src/shared/wire.ts";
import { type Bridge, webLink } from "./bridge.ts";
import { keyStore } from "./keyfile.ts";
import { isCommand } from "./keys.ts";
import { openTarget, saveImage } from "./native.ts";

const home = process.env["PAN_HOME"] ?? path.join(homedir(), ".pan");
const remote = process.env["PAN_DESKTOP_HOST"] ?? "";
const keys = keyStore(home);
let client: PanClient | null = null;
function current() {
  if (!client) {
    throw new Error("pan is offline");
  }
  return client;
}

async function endpoint() {
  try {
    const { port, token } = wire<DaemonInfo>(await Bun.file(path.join(home, "daemon.json")).json());
    return { url: wsUrl(port), token };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error("run pan serve", { cause: error });
    }
    throw new Error("cannot read daemon.json", { cause: error });
  }
}

let opening: Promise<Profile[]> | undefined;
async function connectProfiles() {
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
  const connected = remote ? await connectRemote(remote) : await connect(endpoint);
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
  local();
  const paths = await Utils.openFileDialog({
    startingFolder,
    canChooseFiles: false,
    canChooseDirectory: true,
    allowsMultipleSelection: false,
  });
  return paths[0] || startingFolder;
}

function local() {
  if (remote) {
    throw new Error("unavailable on a remote host");
  }
}

async function settings(patch?: Partial<HostSettings>) {
  if (!patch) {
    return current().settings();
  }
  local();
  const next = await current().settings(patch);
  const changed = Object.entries(next).filter(([key]) => Object.hasOwn(patch, key));
  await saveConfig(home, Object.fromEntries(changed));
  return next;
}

const temporary = new Set<string>();
const shells = new Set<string>();
async function shell(request: ShellRequest) {
  const id = request.id ?? crypto.randomUUID();
  shells.add(id);
  try {
    return await current().shell({ ...request, id });
  } finally {
    shells.delete(id);
  }
}

async function ask(request: AskRequest) {
  const result = await current().ask(request);
  if (result.id) {
    temporary.add(result.id);
  }
  return result;
}

async function settle(id: string, keep: boolean) {
  await (keep ? current().keep(id) : current().discard(id));
  temporary.delete(id);
}

async function closeClient() {
  const connection = client;
  if (connection) {
    await Promise.allSettled([
      ...[...temporary].map(async (id) => connection.discard(id)),
      ...[...shells].map(async (id) => connection.cancelShell(id)),
    ]);
    connection.close();
  }
}

const rpc = BrowserView.defineRPC<Bridge>({
  handlers: {
    messages: {
      waiting: () =>
        Utils.showNotification({
          title: "pan",
          body: remote ? `a session on ${remote} needs you` : "a session needs you",
        }),
      title: (title) => {
        window.setTitle(title);
      },
      openLink: (url) => {
        if (webLink(url)) {
          Utils.openExternal(url);
        }
      },
    },
    requests: {
      connect: connectProfiles,
      profiles: async () => current().profiles(),
      readKeys: keys.read,
      saveKeys: keys.save,
      folder,
      saveImage: async (image) => {
        local();
        return saveImage(home, image);
      },
      copyText: (text) => Utils.clipboardWriteText(text),
      reveal: (file) => {
        local();
        Utils.showItemInFolder(file);
      },
      openTarget: async (target) => {
        local();
        await openTarget(target, home);
      },
      settings,
      ask,
      keep: async (id) => settle(id, true),
      discard: async (id) => settle(id, false),
      project: () => ({ cwd: remote ? "" : (process.env["PAN_PROJECT"] ?? homedir()), remote }),
      sessions: async (query) => current().sessions(query),
      detail: async (id) => current().detail(id),
      start: async (request) => current().start(request),
      send: async (request) => current().send(request),
      answer: async (request) => current().answer(request),
      resolveDir: async (input) => current().resolveDir(input),
      gitStatus: async (input) => current().gitStatus(input),
      shell,
      cancelShell: async (input) => current().cancelShell(input),
      orchestrate: async (input) => current().orchestrate(input),
      configure: async (input) => current().configure(input),
      rename: async (input) => current().rename(input),
      archive: async (input) => current().archive(input),
      curate: async (input) => current().curate(input),
      enhance: async (input) => current().enhance(input),
      runCommand: async (input) => current().runCommand(input),
      release: async (input) => current().release(input),
      handoff: async (input) => current().handoff(input),
      consult: async (input) => current().consult(input),
      img: async (input) => current().img(input),
      usage: async (input) => current().usage(input),
      amphetamine: async (input) => current().amphetamine(input),
      hostInfo: async () => current().hostInfo(),
      groups: async () => current().groups(),
      classify: async (input) => current().classify(input),
      catalog: async () => current().catalog(),
      pending: async () => current().pending(),
      pruneWorktrees: async () => current().pruneWorktrees(),
      version: async () => current().version(),
      interrupt: async (args) => current().interrupt(...args),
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
    label: "session",
    submenu: [
      { label: "new session", action: "session.new" },
      { label: "workflows…", action: "flow.open" },
      { label: "next request", action: "session.waiting" },
      { type: "separator" },
      { label: "prompt history…", action: "prompt.history" },
      { label: "attach image…", action: "prompt.attach" },
      { label: "enhance prompt", action: "prompt.enhance" },
      { label: "change model…", action: "prompt.model" },
      { type: "separator" },
      { label: "find in transcript…", action: "thread.find" },
      { label: "timeline", action: "thread.timeline" },
      { label: "copy last reply", action: "thread.copy" },
    ],
  },
  {
    label: "view",
    submenu: [
      { label: "command palette…", action: "palette.commands" },
      { label: "switch session…", action: "session.switch" },
      { label: "usage…", action: "view.usage" },
      { label: "host settings…", action: "host.settings" },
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
let closing = false;
async function quit() {
  await Promise.race([closeClient(), Bun.sleep(2000)]);
  temporary.clear();
  shells.clear();
  Utils.quit();
}
Electrobun.events.on(
  "before-quit",
  (event: ReturnType<typeof Electrobun.events.events.app.beforeQuit>) => {
    if (temporary.size || shells.size) {
      event.response = { allow: false };
      if (!closing) {
        closing = true;
        void quit();
      }
    } else {
      client?.close();
    }
  },
);
window.on("close", () => Utils.quit());
