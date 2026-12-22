import { profileEnv } from "../../core/config.ts";
import type { Driver, DriverSink, OpenOptions, Profile } from "../../types.ts";
import { listClaude, readClaudeHistory, removeClaudeSession } from "./catalog.ts";
import { searchClaude } from "./search.ts";
import { ClaudeSession } from "./session.ts";
import { fetchClaudeUsage } from "./usage.ts";

export function claudeDriver(dirs: string[]): Driver {
  return {
    provider: "claude",
    list: async () => listClaude(dirs),
    history: async (nativeId) => readClaudeHistory(dirs, nativeId),
    search: async (search) => searchClaude(dirs, search),
    open: async (opts: OpenOptions, sink: DriverSink) => {
      const session = new ClaudeSession(opts, sink);
      if (opts.appMcp) {
        await session.checkApp();
      }
      return session;
    },
    usage: async (profile: Profile) => fetchClaudeUsage(profileEnv(profile)),
    terminal: (nativeId, profile) => ["claude", "--resume", nativeId, ...(profile.args ?? [])],
    remove: async (nativeId) => removeClaudeSession(dirs, nativeId),
    dispose: async () => Promise.resolve(),
  };
}
