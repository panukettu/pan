/** Calls ensureHost once and prints the pid of the daemon it reached. Env: PAN_HOME (a scratch dir), PAN_PORT. */
import { ensureHost, readDaemonInfo } from "../src/cli/daemon.ts";
import { loadConfig } from "../src/core/config.ts";

const config = await loadConfig();
if (!config.home.includes(".agent-temp")) {
  throw new Error("PAN_HOME must be a scratch dir under .agent-temp");
}
const client = await ensureHost(config);
await client.groups();
const info = await readDaemonInfo(config.home);
process.stdout.write(String(info?.pid));
client.close();
