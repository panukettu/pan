import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import type { Config, StartRequest } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

type Agents = ReturnType<typeof fakeDrivers>;
const hosts = new Set<Pan>();

export async function until(check: () => unknown) {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${check.toString()}`);
    await Bun.sleep(10);
  }
}

/** A core with fake agents; given another host's home and agents, it is that host restarted. */
export function host(extra: Partial<Config> = {}, { world, drivers }: Agents = fakeDrivers()) {
  const config = testConfig(extra.home ?? tempHome(), extra);
  const bridge = (token: string) => ({ url: "", headers: { token }, instructions: "" });
  const pan = new Pan({ config, drivers, bridge });
  hosts.add(pan);
  const sent = (id: string) =>
    world.sent.filter((s) => `${s.provider}:${s.nativeId}` === id).map((s) => s.text);
  return {
    pan,
    config,
    world,
    drivers,
    sent,
    quit: async () => {
      hosts.delete(pan);
      await pan.dispose();
    },
    updates: (id: string) => sent(id).filter((text) => text.startsWith("[pan] worker update:")),
    start: async (text: string, cwd = "/work", request: Partial<StartRequest> = {}) => {
      const agents = [{ profile: "claude" }];
      const { sessions, errors } = await pan.start({ agents, cwd, text, ...request });
      if (!sessions[0]) throw new Error(errors.join());
      return sessions[0];
    },
    queue: async (id: string, text: string) => pan.send({ ids: [id], text, delivery: "queue" }),
    allow: async (id: string) => {
      await until(async () => (await pan.detail(id)).prompts.length);
      const [prompt] = (await pan.detail(id)).prompts;
      await pan.answer({ sessionId: id, promptId: prompt!.id, optionId: "allow" });
    },
  };
}

export async function stopHosts() {
  for (const pan of hosts) await pan.dispose();
  hosts.clear();
}

export function git(cwd: string, ...args: string[]) {
  const user = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];
  const run = Bun.spawnSync(["git", "-C", cwd, ...user, ...args]);
  if (!run.success) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

export async function commit(cwd: string, file: string, text: string) {
  await Bun.write(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", file);
}

export async function repository() {
  const repo = path.join(tempHome(), "repo");
  await Bun.write(path.join(repo, ".gitignore"), "secret\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  await commit(repo, "a.txt", "one\n");
  return repo;
}
