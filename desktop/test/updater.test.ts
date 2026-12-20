import { expect, test } from "bun:test";

import { applyThenQuit } from "../updater.ts";
import { fakeUpdater, updateWorld } from "./fake-updater.ts";

const current = { core: "0.23.0", tui: "0.23.0", desktop: "0.23.0" };

test("up to date components report nothing to update", async () => {
  const snapshot = await fakeUpdater(updateWorld({ latest: { ...current } })).check();
  expect(snapshot).toMatchObject({
    desktop: { current: "0.23.0", latest: "0.23.0", available: false, native: true },
    core: { current: "0.23.0", installed: "0.23.0", available: false, restartDaemon: false },
    tui: { current: "0.23.0", latest: "0.23.0", available: false },
  });
  expect(snapshot.checkedAt).toBeNumber();
  expect(snapshot.error).toBeUndefined();
});

test("newer releases are available for desktop, core and tui", async () => {
  const snapshot = await fakeUpdater(updateWorld()).check();
  expect(snapshot).toMatchObject({
    desktop: { current: "0.23.0", latest: "0.24.0", available: true, native: true, ready: false },
    core: { current: "0.23.0", installed: "0.23.0", latest: "0.24.0", available: true },
    tui: { current: "0.23.0", latest: "0.24.0", available: true },
  });
});

test("a missing tui is not offered as an update", async () => {
  const world = updateWorld();
  world.installed.tui = null;
  const snapshot = await fakeUpdater(world).check();
  expect(snapshot.tui).toMatchObject({ current: null, latest: "0.24.0", available: false });
});

test("updating core asks for a daemon restart while the host runs the old version", async () => {
  const world = updateWorld();
  const snapshot = await fakeUpdater(world).apply("core");
  expect(world.log).toEqual(["update core"]);
  expect(snapshot.core).toMatchObject({
    current: "0.23.0",
    installed: "0.24.0",
    available: false,
    restartDaemon: true,
  });
});

test("updating tui installs the latest tui", async () => {
  const world = updateWorld();
  const snapshot = await fakeUpdater(world).apply("tui");
  expect(world.log).toEqual(["update tui"]);
  expect(snapshot.tui).toMatchObject({ current: "0.24.0", available: false });
});

test("a failed component update surfaces its stderr", async () => {
  const world = updateWorld({ fail: "tui" });
  await expect(fakeUpdater(world).apply("tui")).rejects.toThrow("tui download failed");
});

test("updating desktop downloads before applying the native update", async () => {
  const world = updateWorld();
  await fakeUpdater(world).apply("desktop");
  expect(world.log).toEqual(["download", "apply"]);
});

test("a failed native desktop apply surfaces its error", async () => {
  const world = updateWorld({ apply: "failed" });
  await expect(fakeUpdater(world).apply("desktop")).rejects.toThrow("apply failed");
});

test("a desktop apply waiting on drain reports the relaunch", async () => {
  const world = updateWorld({ apply: "drain" });
  const snapshot = await fakeUpdater(world).apply("desktop");
  expect(snapshot.desktop.ready).toBe(true);
});

test("a drained update quits even when the retried apply fails", async () => {
  let quits = 0;
  const quit = () => quits++;
  await applyThenQuit(async () => {}, quit);
  await applyThenQuit(async () => Promise.reject(new Error("apply failed")), quit);
  expect(quits).toBe(2);
});

test("updating all finishes core and tui before restarting desktop", async () => {
  const world = updateWorld();
  const snapshot = await fakeUpdater(world).apply("all");
  expect(world.log).toEqual(["update core", "update tui", "download", "apply"]);
  expect(snapshot.core.restartDaemon).toBe(true);
});

test("without the native updater desktop falls back to versions.json", async () => {
  const world = updateWorld({ native: "missing" });
  const updater = fakeUpdater(world);
  expect((await updater.check()).desktop).toMatchObject({
    current: "0.23.0",
    latest: "0.24.0",
    available: true,
    native: false,
  });
  await expect(updater.apply("desktop")).rejects.toThrow(
    "native updater requires installed pan.app",
  );
  await updater.apply("all");
  expect(world.log).toEqual(["update core", "update tui"]);
});

test("a dev build is not updated natively", async () => {
  const world = updateWorld({ native: "dev" });
  expect((await fakeUpdater(world).check()).desktop).toMatchObject({
    available: true,
    native: false,
  });
});
