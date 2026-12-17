import { Electroview } from "electrobun/view";
import { createRoot } from "react-dom/client";

import type { Listener } from "../src/client/client.ts";
import { App } from "./app.tsx";
import type { Bridge, DesktopApi } from "./bridge.ts";
import type { KeyStore } from "./keys.ts";

const listeners = new Set<Listener>();
const rpc = Electroview.defineRPC<Bridge>({
  maxRequestTime: Infinity,
  handlers: {
    messages: {
      command: (detail) => globalThis.dispatchEvent(new CustomEvent("pan-command", { detail })),
      event: (event) => {
        if (
          event.type === "prompt" &&
          !document.hasFocus() &&
          localStorage.getItem("notify") === "true"
        ) {
          rpc.send.waiting(true);
        }
        for (const listener of listeners) {
          listener(event);
        }
      },
    },
  },
});
export const view = new Electroview({ rpc });

document.addEventListener("dragover", (event) => event.preventDefault());
document.addEventListener("drop", (event) => event.preventDefault());
document.addEventListener("click", (event) => {
  if (event.detail && globalThis.getSelection()?.toString()) {
    return;
  }
  const link =
    event.target instanceof Element && event.target.closest<HTMLButtonElement>("button[data-url]");
  if (link && link.dataset["url"]) {
    rpc.send.openLink(link.dataset["url"]);
  }
});

const api: DesktopApi = {
  connect: async () => rpc.request.connect(),
  profiles: async () => rpc.request.profiles(),
  sessions: async (query) => rpc.request.sessions(query),
  detail: async (id) => rpc.request.detail(id),
  start: async (request) => rpc.request.start(request),
  send: async (request) => rpc.request.send(request),
  answer: async (request) => rpc.request.answer(request),
  resolveDir: async (input) => rpc.request.resolveDir(input),
  gitStatus: async (input) => rpc.request.gitStatus(input),
  shell: async (input) => rpc.request.shell(input),
  cancelShell: async (input) => rpc.request.cancelShell(input),
  orchestrate: async (input) => rpc.request.orchestrate(input),
  configure: async (input) => rpc.request.configure(input),
  rename: async (input) => rpc.request.rename(input),
  archive: async (input) => rpc.request.archive(input),
  curate: async (input) => rpc.request.curate(input),
  enhance: async (input) => rpc.request.enhance(input),
  runCommand: async (input) => rpc.request.runCommand(input),
  release: async (input) => rpc.request.release(input),
  handoff: async (input) => rpc.request.handoff(input),
  consult: async (input) => rpc.request.consult(input),
  img: async (input) => rpc.request.img(input),
  usage: async (input) => rpc.request.usage(input),
  amphetamine: async (input) => rpc.request.amphetamine(input),
  settings: async (input) => rpc.request.settings(input),
  ask: async (input) => rpc.request.ask(input),
  keep: async (input) => rpc.request.keep(input),
  discard: async (input) => rpc.request.discard(input),
  saveImage: async (input) => rpc.request.saveImage(input),
  copyText: async (input) => rpc.request.copyText(input),
  reveal: async (input) => rpc.request.reveal(input),
  openTarget: async (input) => rpc.request.openTarget(input),
  hostInfo: async () => rpc.request.hostInfo(),
  groups: async () => rpc.request.groups(),
  classify: async (input) => rpc.request.classify(input),
  catalog: async () => rpc.request.catalog(),
  pending: async () => rpc.request.pending(),
  pruneWorktrees: async () => rpc.request.pruneWorktrees(),
  version: async () => rpc.request.version(),
  interrupt: async (...args) => rpc.request.interrupt(args),
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

const keys: KeyStore = {
  read: async () => rpc.request.readKeys(),
  save: async (request) => rpc.request.saveKeys(request),
};

const container = document.querySelector("#root");
if (!container) {
  throw new Error("missing root element");
}
const root = createRoot(container);
new MutationObserver(() => rpc.send.title(document.title)).observe(document.head, {
  subtree: true,
  childList: true,
  characterData: true,
});
try {
  const { cwd: initialFolder, remote } = await rpc.request.project(undefined, {
    maxRequestTime: 5000,
  });
  root.render(
    <App
      api={api}
      keys={keys}
      branch={api.gitStatus}
      remote={remote}
      initialFolder={initialFolder}
      folder={async (path) => rpc.request.folder(path, { maxRequestTime: Infinity })}
    />,
  );
} catch {
  root.render(
    <>
      <header />
      <button className="error" type="button" onClick={() => location.reload()}>
        retry startup
      </button>
    </>,
  );
}
