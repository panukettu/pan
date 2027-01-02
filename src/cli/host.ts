import { ahpHandler } from "../ahp/server.ts";
import { Pan } from "../core/pan.ts";
import { mcpHttpHandler } from "../mcp/server.ts";
import { createPeers } from "../native/peers.ts";
import { serve } from "../server/server.ts";
import type { Config, DaemonInfo } from "../types.ts";
import { ensureAhpToken } from "./ahp-token.ts";
import { lockLaunch, removeDaemonInfo, writeDaemonInfo } from "./daemon.ts";

/**
 * Run the core and serve it with a fresh token, the Streamable HTTP MCP bridge on `/mcp` and the AHP endpoint on
 * `/ahp` (persistent `<home>/ahp-token`).
 */
export function startHost(config: Config) {
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const mcpToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  let { port } = config;
  const pan = new Pan({
    config,
    bridge: (sessionToken) => ({
      url: `http://127.0.0.1:${port}/mcp`,
      headers: { authorization: `Bearer ${mcpToken}`, "x-pan-session": sessionToken },
      instructions: config.instructions.bridge,
    }),
  });
  const ahpToken = ensureAhpToken(config.home);
  const ahp = ahpHandler(pan);
  const peers = createPeers(config.remoteHosts, pan);
  const server = serve(pan, config.port, {
    token,
    ahpToken,
    mcpToken,
    mcp: mcpHttpHandler(pan, {
      clientTools: ahp.clientTools,
      peers,
      session: (sessionToken) => pan.tokenInfo(sessionToken),
    }),
    ahp,
  });
  port = server.port ?? config.port;
  const info: DaemonInfo = {
    port,
    pid: process.pid,
    token,
    home: config.home,
  };
  writeDaemonInfo(info);
  return { pan, server, ahp, peers, info };
}

export type Host = ReturnType<typeof startHost>;

/**
 * Stop serving, drain the sessions, then unpublish `daemon.json`, all under the launch lock: a launcher that comes
 * in meanwhile waits and then starts a fresh daemon, never one beside this one while its CLIs are still exiting.
 */
export async function stopHost({ pan, server, ahp, peers, info }: Host) {
  const lock = lockLaunch(info.home);
  try {
    ahp.dispose();
    peers.dispose();
    await server.stop(true);
    await pan.dispose();
    await removeDaemonInfo(info.home);
    lock.run("COMMIT");
  } finally {
    lock.close();
  }
}
