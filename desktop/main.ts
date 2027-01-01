import { homedir } from "node:os";
import path from "node:path";

import Electrobun, {
  ApplicationMenu,
  BrowserView,
  BrowserWindow,
  Dock,
  Updater,
  Utils,
} from "electrobun/main";

import {
  wsUrl,
  type HostSettings,
  type DaemonInfo,
  type McpServersPatch,
} from "../src/client/client.ts";
import { categoryStore, clientHome } from "../src/native/categories.ts";
import { saveConfig } from "../src/native/preferences.ts";
import { connectRemote } from "../src/native/remote.ts";
import { wire } from "../src/shared/wire.ts";
import { applyAppIcon, readAppIcon, saveAppIcon } from "./app-icon.ts";
import { type AppIcon, type Bridge, webLink } from "./bridge.ts";
import { connectLocal, DesktopConnection } from "./connection.ts";
import { keyStore } from "./keyfile.ts";
import { isCommand } from "./keys.ts";
import { installMouseNavigation } from "./mouse-nav.ts";
import { openSource, openTarget, saveAttachment } from "./native.ts";
import { Notifications } from "./notifications.ts";
import { applyThenQuit, createUpdater, systemDeps, type UpdateTarget } from "./updater.ts";
import { rememberFrame, windowFrame } from "./window-frame.ts";

const home = process.env["PAN_HOME"] ?? path.join(homedir(), ".pan");
const remote = process.env["PAN_DESKTOP_HOST"] ?? "";
const keys = keyStore(home);
const categories = await categoryStore(clientHome(home, remote));
const desktop: DesktopConnection = new DesktopConnection(
  async () => (remote ? connectRemote(remote, {}, { client: "desktop" }) : connectLocal(endpoint)),
  (event) => rpc.send.event(event),
);
const { current } = desktop;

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

async function mcpServers(patch?: McpServersPatch) {
  if (!patch) {
    return current().mcpServers();
  }
  local();
  const next = await current().mcpServers(patch);
  await saveConfig(home, { mcpServers: patch });
  return next;
}

async function appIcon(icon?: AppIcon) {
  if (!icon) {
    return readAppIcon(home);
  }
  applyAppIcon(await saveAppIcon(home, icon));
  return icon;
}

let pendingApply = false;
let drainingForApply = false;
async function nativeApply() {
  pendingApply = true;
  drainingForApply = false;
  try {
    await Updater.applyUpdate();
  } catch (error) {
    if (!drainingForApply) {
      throw error;
    }
  } finally {
    pendingApply = false;
  }
  return drainingForApply;
}

const updater = createUpdater({
  ...systemDeps(home),
  native: { ...Updater, applyUpdate: nativeApply },
  hostVersion: async () => current().version(),
});

async function checkUpdates() {
  local();
  return updater.check();
}

async function applyUpdate(target: UpdateTarget) {
  local();
  return updater.apply(target);
}

const notifications = new Notifications(
  {
    setBadge: Dock.setBadge,
    showNotification: Utils.showNotification,
    open: (target) => {
      if (window.isMinimized()) {
        window.unminimize();
      }
      window.activate();
      rpc.send.openNotification(target);
    },
  },
  remote,
);

const rpc = BrowserView.defineRPC<Bridge>({
  handlers: {
    messages: {
      waiting: notifications.sync,
      pullAlerts: notifications.pulls,
      title: (title) => {
        window.setTitle(title);
      },
    },
    requests: {
      connect: desktop.connect,
      profiles: async () => current().profiles(),
      categories,
      readKeys: keys.read,
      saveKeys: keys.save,
      folder,
      saveAttachment: async (image) => {
        local();
        return saveAttachment(home, image);
      },
      copyText: (text) => Utils.clipboardWriteText(text),
      openLink: async (url) => {
        if (webLink(url)) {
          if (!Utils.openExternal(url)) {
            throw new Error("could not open link");
          }
          return;
        }
        local();
        await openSource(url, home);
      },
      reveal: (file) => {
        local();
        Utils.showItemInFolder(file);
      },
      openTarget: async (target) => {
        local();
        await openTarget(target, home);
      },
      settings,
      mcpServers,
      mcpOAuth: async (input) => {
        local();
        return current().mcpOAuth(input);
      },
      checkUpdates,
      applyUpdate,
      appIcon,
      ask: desktop.ask,
      keep: desktop.keep,
      discard: desktop.discard,
      project: () => ({ cwd: remote ? "" : (process.env["PAN_PROJECT"] ?? homedir()), remote }),
      sessions: async (query) => current().sessions(query),
      searchTranscripts: async (query) => current().searchTranscripts(query),
      detail: async (id) => current().detail(id),
      arena: async (input) => current().arena(input),
      arenas: async () => current().arenas(),
      start: async (request) => current().start(request),
      send: async (request) => current().send(request),
      updateQueue: async (request) => current().updateQueue(request),
      answer: async (request) => current().answer(request),
      resolveDir: async (input) => current().resolveDir(input),
      hostLatency: async () => current().latencyMs(),
      listFiles: async (cwd) => current().listFiles(cwd),
      listFolder: async (input) => current().listFolder(input),
      fileChanges: async (input) => current().fileChanges(input),
      previewFile: async (input) => current().previewFile(input),
      branchReview: async (input) => current().branchReview(input),
      branchDiff: async (input) => current().branchDiff(input),
      review: async (input) => current().review(input),
      reviewVersion: async (input) => current().reviewVersion(input),
      reviewPatch: async (input) => current().reviewPatch(input),
      githubAccounts: async () => current().githubAccounts(),
      switchGitHub: async (input) => current().switchGitHub(input),
      pullRequests: async (input) => current().pullRequests(input),
      pullRequest: async (input) => current().pullRequest(input),
      pullRequestDiscussion: async (input) => current().pullRequestDiscussion(input),
      writePullRequest: async (input) => current().writePullRequest(input),
      checkDetail: async (input) => current().checkDetail(input),
      pullRequestChoices: async (input) => current().pullRequestChoices(input),
      pushPlan: async (input) => current().pushPlan(input),
      pushBranch: async (input) => current().pushBranch(input),
      createPullRequest: async (input) => current().createPullRequest(input),
      pullRequestNews: async (input) => current().pullRequestNews(input),
      seePullRequest: async (input) => current().seePullRequest(input),
      gitStatus: async (input) => current().gitStatus(input),
      shell: desktop.shell,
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
      webSearch: async (input) => current().webSearch(input),
      webReader: async (input) => current().webReader(input),
      catalog: async () => current().catalog(),
      providerStatus: async () => current().providerStatus(),
      updateProvider: async (provider) => current().updateProvider(provider),
      pending: async () => current().pending(),
      pruneWorktrees: async () => current().pruneWorktrees(),
      bootstrap: async (request) => current().bootstrap(request),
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
      { label: "toggle category or sub-sessions", action: "session.toggleChildren" },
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
      { label: "search transcripts…", action: "session.search" },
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
  frame: await windowFrame(home),
  url,
  navigationRules: JSON.stringify(["^*", url]),
  rpc,
});
applyAppIcon(await readAppIcon(home));
const stopMouseNavigation = installMouseNavigation((command) => rpc.send.command(command));
const stopNotifications = Utils.onNotificationClick(({ id }) => notifications.click(id));
window.on("will-close", stopNotifications);
rememberFrame(home, window);
Electrobun.events.on(
  "before-quit",
  (event: ReturnType<typeof Electrobun.events.events.app.beforeQuit>) => {
    stopMouseNavigation();
    stopNotifications();
    const retry = pendingApply;
    const next = retry ? () => void applyThenQuit(Updater.applyUpdate, Utils.quit) : Utils.quit;
    if (!desktop.beforeQuit(next)) {
      drainingForApply = retry;
      event.response = { allow: false };
    }
  },
);
