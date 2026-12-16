import { afterAll } from "bun:test";

import { removeTempHomes } from "./fake-driver.ts";

// A core without an injected classifier never reaches TypeSafe's API.
delete process.env["TYPESAFE_API_KEY"];

/** Preloaded (bunfig.toml), so this runs once after the whole run, when every file's core is disposed. */
afterAll(removeTempHomes);
