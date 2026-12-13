import { createRoot } from "react-dom/client";

import { connect } from "../../src/client/client.ts";
import { App } from "../app.tsx";
import type { KeyStore } from "../keys.ts";

const keys: KeyStore = {
  read: async () => (await fetch("/keys")).json(),
  save: async (request) => {
    const response = await fetch("/keys", { method: "POST", body: JSON.stringify(request) });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  },
};

const client = await connect({
  url: new URLSearchParams(location.search).get("url")!,
  token: "desktop-test",
});
async function connectProfiles() {
  if (location.search.includes("offline") && !sessionStorage.getItem("testedOffline")) {
    sessionStorage.setItem("testedOffline", "yes");
    throw new Error("run pan serve");
  }
  return client.profiles();
}

createRoot(document.body).render(
  <App
    api={{
      ...client,
      connect: connectProfiles,
      saveImage: async ({ name }) => "/tmp/" + name,
      copyText: async (text) => navigator.clipboard.writeText(text),
      reveal: async () => {},
      openTarget: async () => {},
    }}
    remote={new URLSearchParams(location.search).get("remote") ?? ""}
    keys={keys}
    branch={async (cwd) =>
      cwd === "/studio"
        ? { branch: "feature/mint", dirty: false, ahead: 0, behind: 0, upstream: false }
        : null
    }
    folder={async () => {
      await new Promise((resolve) =>
        globalThis.addEventListener("folder-picked", resolve, { once: true }),
      );
      return "/garden";
    }}
    initialFolder="/studio"
  />,
);
