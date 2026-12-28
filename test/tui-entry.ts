/** Runs the real TUI in-process on a fake core; used by the PTY test. Env: PAN_HOME (a scratch dir). */
import path from "node:path";

import { saveConfig } from "../src/native/preferences.ts";
import { runTui } from "../src/tui/app.ts";
import type { ConfigPatch } from "../src/types.ts";
import { fakePan } from "./tui-harness.ts";

const home = process.env["PAN_HOME"];
if (!home || !home.includes(".agent-temp")) {
  throw new Error("PAN_HOME must be a scratch dir under .agent-temp");
}
const { pan } = fakePan(home, [
  {
    provider: "codex",
    session: { title: "日本語のレビュー 🚀 wide title", updatedAt: Date.now() - 60_000 },
  },
]);
/** `o` runs this instead of a provider CLI: it only sets its own window title. */
pan.terminal = async () => ({
  argv: ["/bin/sh", "-c", String.raw`printf '\033]0;native\007'`],
  cwd: home,
  env: {},
  clearPrefixes: [],
});
/** what `O` asks Rex to run, before `open ID` */
const PAN_CLI = [process.execPath, path.join(import.meta.dir, "..", "src", "cli", "cli.ts")];
const init = {
  home,
  cwd: home,
  permissions: "ask" as const,
  listRefreshMs: 10_000,
  composerStyle: pan.config.composerStyle,
  panLocation: pan.config.panLocation,
  filter: "",
  sessionBackgrounds: pan.config.sessionBackgrounds,
  assistantBorder: pan.config.assistantBorder,
  agentOutput: pan.config.agentOutput,
  midTurn: pan.config.midTurn,
  panchestrator: pan.config.panchestrator,
  saveConfig: async (patch: ConfigPatch) => saveConfig(home, patch),
  store: { categorized: false, categories: {}, categoryColors: {} },
  saveStore: async () => {},
};
await runTui(pan, init, PAN_CLI);
await pan.dispose();
process.exit(0);
