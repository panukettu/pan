import { expect, test } from "bun:test";
import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";

import { connectRemote } from "../src/native/remote.ts";
import type { PanEvent } from "../src/types.ts";
import { tempHome } from "./fake-driver.ts";
import { startHost, until } from "./host.ts";

const ALIAS = "home-macbook";

/** Answers discovery from `reply`, and forwards TCP in its own process until killed. */
const SSH = `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
const args = Bun.argv.slice(2);
const reply = await Bun.file(import.meta.dir + "/reply").json();
const call = { pid: process.pid, args, env: Object.values(process.env) };
appendFileSync(import.meta.dir + "/calls", JSON.stringify(call) + "\\n");
if (!args.includes("-N")) {
  process.stdout.write(reply.stdout ?? "");
  process.stderr.write(reply.stderr ?? "");
  process.exit(reply.stderr ? 255 : 0);
}
const [local, port, remote, target] = args[args.indexOf("-L") + 1].split(":");
createServer((socket) => {
  const upstream = createConnection(Number(target), remote);
  socket.on("error", () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
  socket.pipe(upstream).pipe(socket);
}).listen(Number(port), local);
`;

interface Call {
  pid: number;
  args: string[];
}

async function fakeSsh(first: object) {
  const dir = tempHome();
  const ssh = path.join(dir, "ssh");
  await Bun.write(ssh, SSH);
  chmodSync(ssh, 0o700);
  const reply = async (next: object) => Bun.write(path.join(dir, "reply"), JSON.stringify(next));
  await reply(first);
  const calls = () =>
    readFileSync(path.join(dir, "calls"), "utf8")
      .trim()
      .split("\n")
      .map((line): Call => JSON.parse(line));
  const forwards = () => calls().filter((call) => call.args.includes("-N"));
  return { ssh, reply, calls, forwards };
}

function alive({ pid }: Call) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

function discovered({ port, token }: ReturnType<typeof startHost>) {
  return { stdout: JSON.stringify({ port, token, version: "1.2.3" }) };
}

test("a remote host is reached over private ssh, found again after a restart, and let go on close", async () => {
  const first = startHost("first-secret");
  await using second = startHost("second-secret");
  const { ssh, reply, calls, forwards } = await fakeSsh(discovered(first));
  const client = await connectRemote(ALIAS, { ssh });
  const links: Extract<PanEvent, { type: "connection" }>[] = [];
  client.subscribe((event) => event.type === "connection" && links.push(event));
  try {
    await client.send({ ids: [await first.start("claude", "FAST one")], text: "FAST two" });
    expect(first.sent()).toEqual(["FAST one", "FAST two"]);
    await reply({ stderr: "no pan host is running" });
    await first[Symbol.asyncDispose]();
    await until(() => calls().length > 2, "a redial while the host is down");
    await reply(discovered(second));
    await until(() => links.at(-1)?.resync, "the restarted host");
    await client.send({ ids: [await second.start("claude", "FAST one")], text: "FAST three" });
    expect(second.sent()).toEqual(["FAST one", "FAST three"]);

    await reply({ stderr: "Permission denied second-secret" });
    process.kill(forwards()[1]!.pid, "SIGKILL");
    await until(() => links.at(-1)?.state === "disconnected", "the refusal");
    expect(links.at(-1)!.reason).toBe(`${ALIAS}: SSH authentication failed (permission denied)`);
    await reply(discovered(second));
    client.reconnect!();
    await until(() => links.at(-1)?.state === "open", "the manual retry");

    const info = await second.pan.hostInfo();
    second.pan.hostInfo = async () => ({ ...info, protocol: 99 });
    await expect(connectRemote(ALIAS, { ssh })).rejects.toThrow("incompatible protocol");
    await expect(connectRemote("-oProxyCommand=x", { ssh })).rejects.toThrow("invalid host alias");
  } finally {
    client.close();
  }
  await until(() => !calls().some(alive), "every ssh to exit");
  expect(JSON.stringify(calls())).not.toMatch(/(first|second)-secret/u);
  for (const { args } of calls()) expect(args).toContain("ControlPath=none");
}, 20_000);
