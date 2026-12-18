import { expect, test } from "bun:test";

import { wsUrl, type PanClient } from "../../src/client/client.ts";
import { Pan } from "../../src/core/pan.ts";
import { serve } from "../../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "../../test/fake-driver.ts";
import { connectLocal, DesktopConnection } from "../connection.ts";

async function host() {
  const cwd = tempHome();
  const { drivers, world } = fakeDrivers();
  const pan = new Pan({ config: testConfig(cwd), drivers });
  const token = "shutdown";
  const daemon = serve(pan, 0, { token });
  const clients: PanClient[] = [];
  const desktop = new DesktopConnection(
    async () => {
      const client = await connectLocal(async () => ({ url: wsUrl(daemon.port!), token }));
      clients.push(client);
      return client;
    },
    () => {},
  );
  await desktop.connect();
  return {
    desktop,
    pan,
    world,
    cwd,
    async [Symbol.asyncDispose]() {
      for (const client of clients) client.close();
      await daemon.stop(true);
      await pan.dispose();
    },
  };
}

async function quit(desktop: DesktopConnection) {
  return new Promise<void>((resolve) => {
    if (desktop.beforeQuit(resolve)) resolve();
  });
}

test("quitting with only an in-flight ask waits for the temporary session and discards it", async () => {
  await using app = await host();
  const { desktop, cwd, world } = app;
  const answer = desktop.ask({ cwd, text: "SLOW", keep: true });
  const done = quit(desktop);
  expect(desktop.beforeQuit(() => {})).toBe(false);
  await expect(desktop.ask({ cwd, text: "late", keep: true })).rejects.toThrow();
  await expect(desktop.connect()).rejects.toThrow();
  expect((await answer).id).toBeTruthy();
  await done;
  expect(world.saved.size).toBe(0);
  expect(desktop.beforeQuit(() => {})).toBe(true);
});

test("quit discards outstanding answers without racing the user's keep or discard", async () => {
  await using app = await host();
  const { desktop, cwd, world, pan } = app;
  const request = { cwd, text: "answer", keep: true };
  const kept = (await desktop.ask(request)).id!;
  const removed = (await desktop.ask(request)).id!;
  await desktop.ask(request);
  const keep = pan.keep.bind(pan);
  pan.keep = async (id) => {
    await Bun.sleep(50);
    await keep(id);
  };
  const discarded: string[] = [];
  const discard = pan.discard.bind(pan);
  pan.discard = async (id) => {
    discarded.push(id);
    await discard(id);
  };
  await Promise.all([desktop.keep(kept), desktop.discard(removed), quit(desktop)]);
  expect(discarded).toHaveLength(2);
  expect([...world.saved.keys()]).toEqual([kept]);
  expect((await pan.sessions()).map((session) => session.id)).toEqual([kept]);
});

test("a stuck ask cannot delay shell cancellation, answer cleanup or exit indefinitely", async () => {
  await using app = await host();
  const { desktop, cwd, world, pan } = app;
  await desktop.ask({ cwd, text: "answer", keep: true });
  pan.ask = async () => new Promise(() => {});
  const answer = desktop.ask({ cwd, text: "stuck", keep: true });
  const shell = pan.shell.bind(pan);
  let cancelled = false;
  pan.shell = async (req) => {
    const result = await shell(req);
    cancelled = result.cancelled;
    return result;
  };
  const command = desktop.shell({ cwd, command: "sleep 10" });
  const results = Promise.allSettled([answer, command]);
  const done = quit(desktop);
  await Bun.sleep(250);
  expect(cancelled).toBe(true);
  expect(world.saved.size).toBe(0);
  await done;
  expect((await results)[0].status).toBe("rejected");
  expect(desktop.beforeQuit(() => {})).toBe(true);
}, 3500);

test("quitting during a connection refresh can still discard a retained answer", async () => {
  await using app = await host();
  const { desktop, cwd, world } = app;
  await desktop.ask({ cwd, text: "answer", keep: true });
  const refresh = desktop.connect();
  await Promise.allSettled([refresh, quit(desktop)]);
  expect(world.saved.size).toBe(0);
  expect(() => desktop.current()).toThrow();
});

test("quit cancels a shell whose reply was lost when the socket dropped", async () => {
  await using app = await host();
  const { desktop, cwd, pan } = app;
  const client = desktop.current();
  const shell = pan.shell.bind(pan);
  const cancelled = new Promise<boolean>((resolve) => {
    pan.shell = async (request) => {
      const result = await shell(request);
      resolve(result.cancelled);
      return result;
    };
  });
  const started = new Promise<void>((resolve) => {
    client.subscribe((event) => {
      if (event.type === "shell") resolve();
    });
  });
  const id = "lost";
  const result = desktop.shell({ id, cwd, command: "printf started; sleep 10" });
  await started;
  client.disconnect?.();
  await expect(result).rejects.toThrow("delivery unknown");
  await desktop.connect();
  await quit(desktop);
  expect(await cancelled).toBe(true);
}, 3000);

test("quit uses the remaining budget to discard answers while the socket reconnects", async () => {
  await using app = await host();
  const { desktop, cwd, world } = app;
  await desktop.ask({ cwd, text: "answer", keep: true });
  const client = desktop.current();
  client.disconnect?.();
  client.reconnect?.();
  await quit(desktop);
  expect(world.saved.size).toBe(0);
});

test("quit closes a newly dialed socket even when the profile lookup stalls", async () => {
  await using app = await host();
  const { desktop, pan } = app;
  const started = new Promise<void>((resolve) => {
    pan.profiles = async () => {
      resolve();
      return new Promise(() => {});
    };
  });
  const refresh = desktop.connect();
  await started;
  await quit(desktop);
  await expect(refresh).rejects.toThrow();
}, 1000);

test("the host removes only a desktop ask whose reply outlives the socket", async () => {
  await using app = await host();
  const { desktop, cwd, world } = app;
  const request = { cwd, text: "SLOW", keep: true };
  const ordinary = desktop.current().ask({ ...request, text: "SLOW ordinary" });
  const temporary = desktop.ask(request);
  const results = Promise.allSettled([ordinary, temporary]);
  const deadline = Date.now() + 2000;
  while (world.sent.length < 2 && Date.now() < deadline) await Bun.sleep(5);
  expect(world.sent).toHaveLength(2);
  desktop.current().close();
  expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
  while ((world.alive.size || world.saved.size > 1) && Date.now() < deadline) await Bun.sleep(10);
  const saved = world.sent.find(({ text }) => text.includes("SLOW ordinary"));
  expect([...world.saved.keys()]).toEqual(["codex:" + saved!.nativeId]);
});

test("retry can replace a connection whose first profiles request never answered", async () => {
  await using app = await host();
  const { desktop, pan } = app;
  const profiles = pan.profiles.bind(pan);
  const started = new Promise<void>((resolve) => {
    pan.profiles = async () => {
      pan.profiles = profiles;
      resolve();
      return new Promise(() => {});
    };
  });
  const first = Promise.allSettled([desktop.connect()]);
  await started;
  const retry = desktop.connect();
  const outcome = await Promise.race([retry, Bun.sleep(400)]);
  expect(outcome).toEqual(await profiles());
  expect((await first)[0].status).toBe("rejected");
});

test("quit cleans up an explicitly discarded answer after a transient discard failure", async () => {
  await using app = await host();
  const { desktop, cwd, world, pan } = app;
  const id = (await desktop.ask({ cwd, text: "temporary", keep: true })).id!;
  const discard = pan.discard.bind(pan);
  pan.discard = async () => {
    pan.discard = discard;
    throw new Error("busy");
  };
  const result = await Promise.allSettled([desktop.discard(id), quit(desktop)]);
  expect(result[0].status).toBe("rejected");
  expect(world.saved.size).toBe(0);
});

test("desktop can reconnect across versions but refuses incompatible protocols", async () => {
  await using app = await host();
  app.pan.version = async () => "0.0.1";
  await app.desktop.connect();
  const hostInfo = await app.pan.hostInfo();
  app.pan.hostInfo = async () => ({ ...hostInfo, protocol: 99 });
  await expect(app.desktop.connect()).rejects.toThrow("protocol");
});
