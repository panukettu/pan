import { afterAll } from "bun:test";

import { removeTempHomes, tempHome } from "./fake-driver.ts";

// A core without an injected classifier never reaches TypeSafe's API.
delete process.env["TYPESAFE_API_KEY"];

// Only the live tests may read, and so rewrite, the developer's own config.
if (process.env["PAN_LIVE"] !== "1") {
  process.env["PAN_HOME"] = tempHome();
}

/** Preloaded (bunfig.toml), so this runs once after the whole run, when every file's core is disposed. */
afterAll(removeTempHomes);
