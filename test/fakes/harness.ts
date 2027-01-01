import { writeFileSync } from "node:fs";

import { Pan } from "../../src/core/pan.ts";
import type { Driver, PanApi, ProviderId } from "../../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "../fake-driver.ts";

export function fakeCli(provider: ProviderId) {
  const root = tempHome();
  const script = import.meta.dir + "/stdio.ts";
  const wrapper = `#!/bin/sh
echo $$ >> "\${FAKE_PID_FILE:-${root}/pids}"
exec "${process.execPath}" "${script}" ${provider} "${root}" "$@"
`;
  writeFileSync(root + "/" + provider, wrapper, { mode: 0o755 });
  const saved = process.env["PATH"];
  process.env["PATH"] = `${root}:${saved}`;
  return {
    root,
    remove: () => {
      process.env["PATH"] = saved;
    },
  };
}

export function panOn(driver: Driver) {
  const drivers = { ...fakeDrivers().drivers, [driver.provider]: driver };
  return new Pan({ config: testConfig(tempHome()), drivers });
}

export async function until<T>(check: () => T | undefined | false, ms = 3000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

export function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function afterFirstTurn(pan: PanApi, profile: string, text: string) {
  const { sessions, errors } = await pan.start({ agents: [{ profile }], cwd: tempHome(), text });
  if (errors.length) throw new Error(errors.join("\n"));
  await pan.wait({ ids: [sessions[0]!.id] });
  return sessions[0]!;
}

export async function afterTurnOf(pan: PanApi, id: string, act: () => Promise<void>) {
  await act();
  const { entries } = await pan.wait({ ids: [id] });
  return entries[0]!.reply;
}
