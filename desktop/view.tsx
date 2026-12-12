import { Electroview } from "electrobun/view";
import { createRoot } from "react-dom/client";

import type { Listener } from "../src/client/client.ts";
import { App } from "./app.tsx";
import type { Bridge, DesktopApi } from "./bridge.ts";
import type { KeyStore } from "./keys.ts";

const listeners = new Set<Listener>();
const rpc = Electroview.defineRPC<Bridge>({
  maxRequestTime: 120_000,
  handlers: {
    messages: {
      command: (detail) => globalThis.dispatchEvent(new CustomEvent("pan-command", { detail })),
      event: (event) => {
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
  if (event.target instanceof HTMLButtonElement && event.target.dataset["url"]) {
    rpc.send.openLink(event.target.dataset["url"]);
  }
});

const api: DesktopApi = {
  profiles: async () => rpc.request.profiles(),
  sessions: async (query) => rpc.request.sessions(query),
  detail: async (id) => rpc.request.detail(id),
  start: async (request) => rpc.request.start(request),
  send: async (request) => rpc.request.send(request),
  answer: async (request) => rpc.request.answer(request),
  interrupt: async (id) => rpc.request.interrupt(id),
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
try {
  const initialFolder = await rpc.request.project(undefined, { maxRequestTime: 5000 });
  root.render(
    <App
      api={api}
      keys={keys}
      branch={async (cwd) => rpc.request.branch(cwd)}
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
