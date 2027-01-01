import type { NotificationOptions } from "electrobun/main";
import { createRoot } from "react-dom/client";

import { connect } from "../../src/client/client.ts";
import { App } from "../app.tsx";
import { openNotification, type OpenTarget } from "../bridge.ts";
import type { KeyStore } from "../keys.ts";
import { Notifications } from "../notifications.ts";
import { fakeProviders, providerWorld, type ProviderWorld } from "./fake-providers.ts";
import { fakeUpdater, updateWorld, type UpdateWorld } from "./fake-updater.ts";

interface Dock {
  badge: string;
  notifications: NotificationOptions[];
  activations: number;
  click: (index: number) => void;
}

declare global {
  interface Window {
    dock: Dock;
    openedLinks: string[];
    openedTargets: OpenTarget[];
    updates: UpdateWorld;
    providers: ProviderWorld;
  }
}

window.openedLinks = [];
window.openedTargets = [];
const remote = new URLSearchParams(location.search).get("remote") ?? "";
window.dock = {
  badge: "",
  notifications: [],
  activations: 0,
  click: (index) => notifications.click(String(index)),
};
const notifications = new Notifications(
  {
    setBadge: (label) => {
      window.dock.badge = label;
      return true;
    },
    showNotification: (options) => String(window.dock.notifications.push(options) - 1),
    open: (target) => {
      window.dock.activations += 1;
      openNotification(target);
    },
  },
  remote,
);

const keys: KeyStore = {
  read: async () => (await fetch("/keys")).json(),
  save: async (request) => {
    const response = await fetch("/keys", { method: "POST", body: JSON.stringify(request) });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  },
};

const client = await connect(
  {
    url: new URLSearchParams(location.search).get("url")!,
    token: "desktop-test",
  },
  { client: "desktop" },
);
window.addEventListener("test-disconnect", () => client.disconnect?.("host stopped"));
window.updates = updateWorld();
const updater = fakeUpdater(window.updates);
window.providers = providerWorld({ supported: !location.search.includes("legacy-host") });
const providers = fakeProviders(window.providers);

async function connectProfiles() {
  const failures = new URLSearchParams(location.search).get("offline");
  const failed = Number(sessionStorage.getItem("testedOffline"));
  if (failures !== null && failed < (Number(failures) || 1)) {
    sessionStorage.setItem("testedOffline", String(failed + 1));
    throw new Error("run pan serve");
  }
  return client.profiles();
}

async function branch(cwd: string) {
  if (cwd === "/studio") {
    return { branch: "feature/mint", dirty: false, ahead: 0, behind: 0, upstream: false };
  }
  if (cwd.includes("/worktrees/")) {
    return {
      branch: "pan/main/codex/12-12/02-23",
      dirty: true,
      ahead: 3,
      behind: 1,
      upstream: true,
    };
  }
  return null;
}

createRoot(document.querySelector("#root")!).render(
  <App
    api={{
      ...client,
      categories: async (patch) => {
        const opts = patch ? { method: "POST", body: JSON.stringify(patch) } : {};
        return (await fetch("/categories", opts)).json();
      },
      hostLatency: async () => client.latencyMs(),
      hostInfo: async () => {
        const host = providers.hostInfo(await client.hostInfo());
        if (location.search.includes("legacy-host")) {
          host.capabilities = host.capabilities.filter(
            (name) => name !== "review" && name !== "github",
          );
        }
        return host;
      },
      providerStatus: providers.status,
      updateProvider: providers.update,
      connect: connectProfiles,
      saveAttachment: async ({ name }) => "/tmp/" + name,
      copyText: async (text) => navigator.clipboard.writeText(text),
      reveal: async () => {},
      openTarget: async (target) => {
        window.openedTargets.push(target);
      },
      openLink: async (url) => {
        if (location.search.includes("no-browser")) throw new Error("could not open link");
        window.openedLinks.push(url);
      },
      checkUpdates: updater.check,
      applyUpdate: updater.apply,
      appIcon: async (icon) => icon ?? "primary",
    }}
    waiting={notifications.sync}
    pullAlerts={notifications.pulls}
    remote={remote}
    keys={keys}
    branch={branch}
    folder={async () => {
      await new Promise((resolve) =>
        globalThis.addEventListener("folder-picked", resolve, { once: true }),
      );
      return "/garden";
    }}
    initialFolder="/studio"
  />,
);
