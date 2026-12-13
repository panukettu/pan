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
if (location.search.includes("offline")) {
  const profiles = client.profiles;
  client.profiles = async () => {
    client.profiles = profiles;
    throw new Error("run pan serve");
  };
}
createRoot(document.body).render(
  <App
    api={client}
    keys={keys}
    branch={async (cwd) => (cwd === "/studio" ? "feature/mint" : "")}
    folder={async () => {
      await new Promise((resolve) =>
        globalThis.addEventListener("folder-picked", resolve, { once: true }),
      );
      return "/garden";
    }}
    initialFolder="/studio"
  />,
);
