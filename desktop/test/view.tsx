import { createRoot } from "react-dom/client";

import { connect } from "../../src/client/client.ts";
import { App } from "../app.tsx";

const client = await connect(new URLSearchParams(location.search).get("url")!, {
  token: "desktop-test",
});
if (location.search.includes("offline")) {
  const profiles = client.profiles;
  client.profiles = async () => {
    client.profiles = profiles;
    throw new Error("offline");
  };
}
createRoot(document.body).render(
  <App api={client} folder={async () => "/garden"} initialFolder="/studio" />,
);
