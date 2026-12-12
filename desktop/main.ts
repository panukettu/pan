import { homedir } from "node:os";
import path from "node:path";

import { ApplicationMenu, BrowserView, BrowserWindow, Utils } from "electrobun/main";

import { connect, type DaemonInfo, type PanClient, type Profile } from "../src/client/client.ts";
import { wire } from "../src/shared/wire.ts";
import { type Bridge, webLink } from "./bridge.ts";

const home = process.env["PAN_HOME"] ?? path.join(homedir(), ".pan");
let client: PanClient | null = null;
function current() {
  if (!client) {
    throw new Error("pan is offline");
  }
  return client;
}

async function daemon() {
  return wire<DaemonInfo>(await Bun.file(path.join(home, "daemon.json")).json());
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
  opening ??= openClient();
  try {
    return await opening;
  } finally {
    opening = undefined;
  }
}

async function openClient() {
  const { port } = await daemon();
  const connected = await connect(`ws://127.0.0.1:${port}/ws`, { token: async () => token(port) });
  try {
    const available = await connected.profiles();
    client?.close();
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
      folder,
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
    label: "window",
    submenu: [
      { label: "close", role: "close", accelerator: "Cmd+W" },
      { label: "minimize", role: "minimize", accelerator: "Cmd+M" },
      { label: "zoom", role: "zoom" },
      { label: "toggle full screen", role: "toggleFullScreen", accelerator: "Ctrl+Cmd+F" },
    ],
  },
]);

export const window = new BrowserWindow({
  title: "pan",
  titleBarStyle: "hiddenInset",
  frame: { width: 1180, height: 780 },
  url: "views://desk/index.html",
  rpc,
});
window.on("close", () => client?.close());
