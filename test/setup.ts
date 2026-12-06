import { afterAll } from "bun:test";

import { removeTempHomes } from "./fake-driver.ts";

/** Preloaded (bunfig.toml), so this runs once after the whole run, when every file's core is disposed. */
afterAll(removeTempHomes);
