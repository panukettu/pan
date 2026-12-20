import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { ensureAhpToken } from "../src/cli/ahp-token.ts";
import { startHost, stopHost } from "../src/cli/host.ts";
import { tempHome, testConfig } from "./fake-driver.ts";

const CLI = path.join(import.meta.dir, "..", "src", "cli", "cli.ts");
const PORT = 47_123;
const OTHER_HOST = { address: "devbox:9000/ahp", name: "devbox", connectionToken: "other" };

const JSONC = `// user settings
{
    "editor.fontSize": 14, // keep me
    /* agents */
    "chat.remoteAgentHosts": [
        ${JSON.stringify(OTHER_HOST)},
    ],
    "chat.workspaceRemoteAgentHosts": [${JSON.stringify(OTHER_HOST)},],
    "files.exclude": { "**/.git": true, },
}
`;

interface Run {
  stdout: string;
  code: number;
}

async function cli(home: string, args: string[]): Promise<Run> {
  const proc = Bun.spawn([process.execPath, CLI, "vscode", ...args], {
    stdout: "pipe",
    stderr: "inherit",
    timeout: 10_000,
    env: { ...process.env, PAN_HOME: home, PAN_PORT: String(PORT) },
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { stdout, code };
}

async function settingsOf(file: string): Promise<Record<string, unknown>> {
  return Bun.JSONC.parse(await Bun.file(file).text()) as Record<string, unknown>;
}

async function tokenOf(home: string) {
  return (await Bun.file(path.join(home, "ahp-token")).text()).trim();
}

function firstFrame(socket: WebSocket) {
  return new Promise<unknown>((resolve, reject) => {
    socket.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), {
      once: true,
    });
    socket.addEventListener("error", reject, { once: true });
  });
}

async function vscodeSocket(url: string) {
  const socket = new WebSocket(url, { headers: { origin: "vscode-file://vscode-app" } });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  return socket;
}

async function jsoncSettings(home: string) {
  const file = path.join(home, "settings.json");
  await Bun.write(file, JSONC);
  return file;
}

describe("pan vscode", () => {
  test("setup creates a missing settings file and an owner-only token", async () => {
    const home = tempHome();
    const file = path.join(home, "Code", "User", "settings.json");
    const run = await cli(home, ["--settings", file]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(file);
    expect(run.stdout).toContain(`127.0.0.1:${PORT}/ahp`);
    expect(run.stdout).toContain("serve: not running");
    const token = await tokenOf(home);
    expect(token).toMatch(/^[0-9a-f]{64}$/u);
    expect(statSync(path.join(home, "ahp-token")).mode & 0o777).toBe(0o600);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const host = { address: `127.0.0.1:${PORT}/ahp`, name: "pan", connectionToken: token };
    expect(JSON.parse(await Bun.file(file).text())).toEqual({
      "chat.remoteAgentHostsEnabled": true,
      "chat.remoteAgentHosts": [host],
      "chat.workspaceRemoteAgentHosts": [host],
    });
  });

  test("setup makes an existing token and settings file owner-only", async () => {
    const home = tempHome();
    const file = await jsoncSettings(home);
    const tokenFile = path.join(home, "ahp-token");
    await Bun.write(tokenFile, "existing\n");
    chmodSync(file, 0o644);
    chmodSync(tokenFile, 0o644);
    expect((await cli(home, ["setup", "--settings", file])).code).toBe(0);
    expect(await tokenOf(home)).toBe("existing");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("setup edits JSONC in place and updates its entry on re-run", async () => {
    const home = tempHome();
    const file = await jsoncSettings(home);
    expect((await cli(home, ["setup", "--settings", file, "--port", "1111"])).code).toBe(0);
    await Bun.write(path.join(home, "ahp-token"), "rotated\n");
    expect((await cli(home, ["setup", "--settings", file, "--port", "2222"])).code).toBe(0);
    const text = await Bun.file(file).text();
    for (const comment of ["// user settings", "// keep me", "/* agents */"]) {
      expect(text).toContain(comment);
    }
    const host = { address: "127.0.0.1:2222/ahp", name: "pan", connectionToken: "rotated" };
    expect(await settingsOf(file)).toEqual({
      "editor.fontSize": 14,
      "chat.remoteAgentHosts": [OTHER_HOST, host],
      "chat.workspaceRemoteAgentHosts": [OTHER_HOST, host],
      "files.exclude": { "**/.git": true },
      "chat.remoteAgentHostsEnabled": true,
    });
  });

  test("setup appends after a trailing comma and inline comment on the last property", async () => {
    const home = tempHome();
    const file = path.join(home, "settings.json");
    await Bun.write(file, `{\n    "editor.fontSize": 14,\n    "foo": false, // note\n}\n`);
    expect((await cli(home, ["--settings", file])).code).toBe(0);
    const text = await Bun.file(file).text();
    expect(text).toStartWith(
      `{\n    "editor.fontSize": 14,\n    "foo": false, // note\n    "chat.`,
    );
    expect(await settingsOf(file)).toMatchObject({
      foo: false,
      "chat.remoteAgentHostsEnabled": true,
    });
  });

  test("status reports the configured host and whether its token matches", async () => {
    const home = tempHome();
    const file = await jsoncSettings(home);
    expect((await cli(home, ["status", "--settings", file])).stdout).toContain("not configured");
    await cli(home, ["setup", "--settings", file]);
    const configured = await cli(home, ["status", "--settings", file]);
    expect(configured.code).toBe(0);
    expect(configured.stdout).toContain(`chat.remoteAgentHosts: 127.0.0.1:${PORT}/ahp`);
    expect(configured.stdout).toContain(`chat.workspaceRemoteAgentHosts: 127.0.0.1:${PORT}/ahp`);
    expect(configured.stdout).toContain("token: matches");
    expect(configured.stdout).toEndWith("\nconfigured\n");
    await Bun.write(path.join(home, "ahp-token"), "rotated\n");
    const stale = await cli(home, ["status", "--settings", file]);
    expect(stale.stdout).toContain("token: differs from");
    expect(stale.stdout).toContain("not configured");
  });

  test("remove drops only pan's entry from both host lists", async () => {
    const home = tempHome();
    const file = await jsoncSettings(home);
    await cli(home, ["setup", "--settings", file]);
    const run = await cli(home, ["remove", "--settings", file]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`removed "pan" from ${file}`);
    expect(await Bun.file(file).text()).toContain("// keep me");
    expect(await settingsOf(file)).toEqual({
      "editor.fontSize": 14,
      "chat.remoteAgentHosts": [OTHER_HOST],
      "chat.workspaceRemoteAgentHosts": [OTHER_HOST],
      "files.exclude": { "**/.git": true },
      "chat.remoteAgentHostsEnabled": true,
    });
  });

  test("setup points VS Code at the running host's /ahp endpoint", async () => {
    const home = tempHome();
    const host = startHost(testConfig(home));
    try {
      const file = path.join(home, "settings.json");
      const port = String(host.info.port);
      expect((await cli(home, ["setup", "--settings", file, "--port", port])).code).toBe(0);
      const [entry] = (await settingsOf(file))["chat.remoteAgentHosts"] as Record<string, string>[];
      const socket = await vscodeSocket(
        `ws://${entry?.["address"]}?tkn=${entry?.["connectionToken"]}`,
      );
      const params = {
        clientId: "vscode",
        protocolVersions: ["1.0.0"],
        initialSubscriptions: ["ahp-root://"],
      };
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params }));
      expect(await firstFrame(socket)).toMatchObject({
        id: 1,
        result: {
          protocolVersion: "1.0.0",
          snapshots: [
            {
              resource: "ahp-root://",
              state: {
                agents: expect.arrayContaining([
                  expect.objectContaining({ protectedResources: [] }),
                ]),
              },
            },
          ],
        },
      });
      socket.close();
    } finally {
      await stopHost(host);
    }
  });
});

test("a concurrent token creator wins even while setup generates its own token", async () => {
  const home = tempHome();
  const file = path.join(home, "ahp-token");
  const random = crypto.getRandomValues.bind(crypto);
  const generate = spyOn(crypto, "getRandomValues").mockImplementationOnce((bytes) => {
    writeFileSync(file, "other-process\n", { flag: "wx", mode: 0o644 });
    return random(bytes);
  });
  try {
    expect(ensureAhpToken(home)).toBe("other-process");
    expect(await tokenOf(home)).toBe("other-process");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  } finally {
    generate.mockRestore();
  }
});
