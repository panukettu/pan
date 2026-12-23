import { expect, test } from "bun:test";

import { defineElectrobunRPC } from "../.hutch/devkit/api/shared/rpc.ts";
import type { Bridge } from "../bridge.ts";
import { desktopRequests, readTimeout } from "../requests.ts";

test("slow reads expire but long operations and writes can still finish", async () => {
  expect(Number.isFinite(readTimeout)).toBe(true);
  const rpc = defineElectrobunRPC<Bridge, "webview">("webview", {
    maxRequestTime: 20,
    handlers: {},
  });
  let receive!: (packet: unknown) => void;
  rpc.setTransport({
    registerHandler: (handler) => {
      receive = handler;
    },
    send: ({ id, method }) => {
      setTimeout(() => receive({ type: "response", id, success: true, payload: method }), 80);
    },
  });
  const api = desktopRequests(rpc.request);
  const calls = await Promise.allSettled([
    api.sessions(),
    api.providerStatus(),
    api.settings(),
    api.amphetamine(),
    api.settings({ permissions: "full" }),
    api.amphetamine(false),
    api.ask({ cwd: "/", text: "question" }),
    api.shell({ cwd: "/", command: "pwd" }),
    api.keep("kept"),
    api.pruneWorktrees(),
    api.updateProvider("codex"),
    api.mcpOAuth({ server: "mail", action: "login" }),
  ]);
  for (const read of calls.slice(0, 4)) {
    expect(read).toMatchObject({ status: "rejected", reason: new Error("RPC request timed out.") });
  }
  expect(calls.slice(4).map((call) => call.status)).toEqual(Array(8).fill("fulfilled"));
});
