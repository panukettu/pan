import { Electroview } from "electrobun/view";
import { createRoot } from "react-dom/client";

import type { Listener } from "../src/client/client.ts";
import { App } from "./app.tsx";
import { openPending, type Bridge, type DesktopApi } from "./bridge.ts";
import type { KeyStore } from "./keys.ts";
import { desktopRequests, noDeadline, readTimeout } from "./requests.ts";

const listeners = new Set<Listener>();
const rpc = Electroview.defineRPC<Bridge>({
  maxRequestTime: readTimeout,
  handlers: {
    messages: {
      openPending,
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
  const link =
    event.target instanceof Element && event.target.closest<HTMLButtonElement>("button[data-url]");
  if (link && link.dataset["url"]) {
    rpc.send.openLink(link.dataset["url"]);
  }
});

const api: DesktopApi = {
  ...desktopRequests(rpc.request),
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

const keys: KeyStore = {
  read: async () => rpc.request.readKeys(),
  save: async (request) => rpc.request.saveKeys(request, noDeadline),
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
      waiting={rpc.send.waiting}
      keys={keys}
      branch={api.gitStatus}
      remote={remote}
      initialFolder={initialFolder}
      folder={async (path) => rpc.request.folder(path, noDeadline)}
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
