import { createRoot } from "react-dom/client";

import { connect } from "../../src/client/client.ts";
import { wire } from "../../src/shared/wire.ts";
import { App } from "../app.tsx";
import type { Attachment, DesktopApi } from "../bridge.ts";
import { defaultText } from "../keys.ts";
import { createUpdater, type NativeUpdater } from "../updater.ts";

const updates: string[] = [];
function log(step: string) {
  updates.push(step);
  document.body.dataset["updates"] = String(updates);
}

const release = { version: "0.2.0", updateAvailable: true, updateReady: false };
const native = {
  getLocalInfo: async () => ({ channel: "stable", updateAuthority: "direct" }),
  checkForUpdate: async () => release,
  updateInfo: () => release,
  downloadUpdate: async () => log("download"),
  applyUpdate: async () => log("apply"),
};

/** The first core update fails; the second installs the release. */
async function run([, command]: string[]) {
  if (command === "update") log("core");
  const code = command === "update" && updates.length === 1 ? 1 : 0;
  const stdout = updates.length > 1 ? "pan 0.2.0" : "pan 0.1.0";
  return { code, stdout, stderr: "core download failed" };
}

const updater = createUpdater({
  native: wire<NativeUpdater>(native),
  run,
  fetch: async () => Response.json({ core: "v0.2.0", desktop: "v0.2.0" }),
  manifestUrl: "",
  hostVersion: async () => "0.1.0",
  desktopVersion: "0.1.0",
  bin: "",
});
const url = new URLSearchParams(location.search).get("url")!;
const client = await connect({ url, token: "desktop-test" }, { client: "desktop" });
const keys = { path: "", text: defaultText };
const ignore = async () => {};

createRoot(document.querySelector("#root")!).render(
  <App
    api={wire<DesktopApi>({
      ...client,
      connect: client.profiles,
      categories: async () => ({ categories: {}, categoryColors: {} }),
      hostLatency: async () => client.latencyMs(),
      saveAttachment: async ({ name }: Attachment) => "/tmp/" + name,
      checkUpdates: updater.check,
      applyUpdate: updater.apply,
      appIcon: async () => "primary",
    })}
    waiting={ignore}
    pullAlerts={ignore}
    keys={{ read: async () => keys, save: async () => keys }}
    branch={async () => null}
    folder={async (path) => path}
    initialFolder="/studio"
  />,
);
