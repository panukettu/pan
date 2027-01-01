import { afterEach, expect, test } from "bun:test";

import { connect } from "../src/client/client.ts";
import { Store } from "../src/core/store.ts";
import { serve } from "../src/server/server.ts";
import { EMPTY_DRAFT } from "../src/shared/drafts.ts";
import { tuiPersistence } from "../src/tui/persist.ts";
import { host, stopHosts, until } from "./core-harness.ts";
import { tempHome } from "./fake-driver.ts";

afterEach(stopHosts);

test("two clients see a group's permission requests, and only one answer counts", async () => {
  const { pan } = host();
  const server = serve(pan, 0, { token: "secret" });
  const endpoint = { url: `ws://127.0.0.1:${server.port}/ws`, token: "secret" };
  const [client, peer] = [await connect(endpoint), await connect(endpoint)];
  const request = { agents: [{ profile: "all" }], cwd: "/work", text: "PERMIT delete" };
  const ids = (await client.start(request)).sessions.map((s) => s.id);
  const [claude = ""] = ids;
  await until(async () => (await peer.pending()).length === 3);
  const deny = { sessionId: claude, promptId: "p1", optionId: "deny" };
  const answers = await Promise.allSettled([client.answer(deny), peer.answer(deny)]);
  expect(answers.map((a) => a.status).toSorted()).toEqual(["fulfilled", "rejected"]);
  await client.wait({ ids: [claude] });
  const reply = (await peer.detail(claude)).items.at(-1);
  expect(reply).toMatchObject({ text: "claude heard: PERMIT delete (deny)" });
  expect((await peer.pending()).map((p) => p.sessionId)).toEqual(ids.slice(1));
  client.close();
  peer.close();
  await server.stop(true);
});

test("after a restart a session resumes once, with its history and permissions", async () => {
  const first = host();
  const { id } = await first.start("remember FOX", "/work", { permissions: "full" });
  const audit = await first.start("FAST audit", "/work", { readOnly: true });
  await first.pan.wait({ ids: [id] });
  await first.quit();
  const { pan, world, sent } = host({ home: first.config.home }, first);
  expect((await pan.searchTranscripts({ query: "fox" }))[0]?.sessionId).toBe(id);
  const opened = world.opened.length;
  await Promise.all(["FAST a", "FAST b"].map(async (text) => pan.send({ ids: [id], text })));
  expect(world.opened).toHaveLength(opened + 1);
  expect(world.opened.at(-1)).toMatchObject({ resume: id.split(":")[1], permissions: "full" });
  expect(sent(id)).toEqual(["remember FOX", "FAST a", "FAST b"]);
  const texts = (await pan.detail(id)).items.flatMap((i) => (i.kind === "user" ? [i.text] : []));
  expect(texts).toEqual(sent(id));
  await pan.send({ ids: [audit.id], text: "FAST more" });
  expect(world.opened.at(-1)).toMatchObject({ readOnly: true, bridge: null });
});

test("a session that another pan process runs isn't started a second time", async () => {
  const { pan, config, world, start } = host();
  const { id } = await start("FAST");
  await pan.release(id);
  const other = new Store(config.home);
  other.claim(id, process.ppid);
  await expect(pan.send({ ids: [id], text: "x" })).rejects.toThrow("open in another pan process");
  other.unclaim(id, process.ppid);
  other.claim(id, 2 ** 22 + 7);
  other.close();
  await pan.send({ ids: [id], text: "FAST its process is gone" });
  expect(world.opened).toHaveLength(2);
});

test("queued messages can be changed until their turn, and each is sent once, in order", async () => {
  const { pan, world, sent, start, queue, allow } = host();
  const { id } = await start("PERMIT");
  await pan.send({ ids: [id], text: "FAST a", images: ["/one.png"], delivery: "queue" });
  await queue(id, "FAST b");
  await queue(id, "FAST c");
  const [a, b, c] = (await pan.detail(id)).followups!.messages;
  await pan.updateQueue({ id, action: "edit", messageId: a!.id, text: "FAST edited" });
  await pan.updateQueue({ id, action: "up", messageId: b!.id });
  await pan.updateQueue({ id, action: "remove", messageId: c!.id });
  expect(sent(id)).toEqual(["PERMIT"]);
  await allow(id);
  await until(() => sent(id).length === 3);
  expect(sent(id)).toEqual(["PERMIT", "FAST b", "FAST edited"]);
  expect(world.sent.at(-1)?.images).toEqual(["/one.png"]);
  const together = ["PERMIT", "FAST one", "FAST two"];
  await Promise.all(together.map(async (text) => queue(id, text)));
  expect(sent(id).slice(3)).toEqual(["PERMIT"]);
  await allow(id);
  await until(() => sent(id).length === 6);
  expect(sent(id).slice(3)).toEqual(together);
});

test("a message steers the running turn; one the agent refuses keeps its place for a retry", async () => {
  const { pan, world, sent, start, queue, allow } = host();
  const { id } = await start("PERMIT");
  const waiting = async () => (await pan.detail(id)).followups!.messages.map((m) => m.text);
  world.steers = true;
  for (const text of ["one", "FAST two", "FAST three"]) await queue(id, text);
  const [one, two] = (await pan.detail(id)).followups!.messages;
  world.failNextSend.add(id);
  const refused = pan.updateQueue({ id, action: "steer", messageId: two!.id });
  await expect(refused).rejects.toThrow("send failed");
  expect(await waiting()).toEqual(["one", "FAST two", "FAST three"]);
  await pan.updateQueue({ id, action: "steer", messageId: one!.id });
  expect(sent(id)).toEqual(["PERMIT", "one"]);
  await pan.updateQueue({ id, action: "resume" });
  world.failNextSend.add(id);
  await allow(id);
  await until(async () => (await pan.detail(id)).followups?.paused);
  expect(await waiting()).toEqual(["FAST two", "FAST three"]);
  await pan.updateQueue({ id, action: "resume" });
  await until(() => sent(id).length === 4);
  expect(sent(id)).toEqual(["PERMIT", "one", "FAST two", "FAST three"]);
});

test("an interrupt holds the queue, a crash returns it as text, and a release drops it", async () => {
  const { pan, world, sent, start, queue } = host();
  const { id } = await start("PERMIT");
  await queue(id, "PERMIT next");
  await queue(id, "lost work");
  await pan.interrupt(id);
  expect((await pan.detail(id)).followups?.paused).toContain("interrupt");
  expect(sent(id)).toEqual(["PERMIT"]);
  await pan.updateQueue({ id, action: "resume" });
  await until(() => sent(id).length === 2);
  world.sinks.get(id)!({ type: "exit", error: "crash" });
  const { items } = await pan.detail(id);
  expect(JSON.stringify(items.at(-1))).toMatch(/notice.*lost work/u);
  await queue(id, "PERMIT again");
  await queue(id, "dropped");
  await pan.release(id);
  await queue(id, "FAST back");
  expect(sent(id)).toEqual(["PERMIT", "PERMIT next", "PERMIT again", "FAST back"]);
});

test("a full session compacts before its queue runs; an interrupt then sends nothing", async () => {
  const { pan, world, sent, start, queue, allow } = host({ compactAt: 80 });
  const { id } = await start("FULL PERMIT");
  await queue(id, "next");
  await allow(id);
  await until(() => sent(id).length === 3);
  expect(sent(id)).toEqual(["FULL PERMIT", "/compact", "next"]);
  world.compaction.ms = 1000;
  const full = await start("FULL");
  await until(() => sent(full.id).includes("/compact"));
  const held = Promise.allSettled([pan.send({ ids: [full.id], text: "held" })]);
  await Bun.sleep(5);
  await pan.interrupt(full.id);
  expect(String(Object.values((await held)[0]))).toContain("not sent: interrupted");
  expect(sent(full.id)).toEqual(["FULL", "/compact"]);
});

test("a parent hears once of each result it asked for, and not of the user's own", async () => {
  const { pan, world, start, updates } = host();
  const parent = (await start("FAST parent")).id;
  const child = (await start("FAST first job", "/work", { parentId: parent })).id;
  const ids = [child];
  await until(() => updates(parent).length === 1);
  expect(updates(parent)[0]).toContain("claude heard: FAST first job");
  await pan.send({ ids, text: "FAST from the user" });
  await pan.send({ ids, text: "SLOW waited for", callerId: parent });
  const { entries } = await pan.wait({ ids, callerId: parent });
  expect(entries[0]?.reply).toBe("claude heard: SLOW waited for");
  await Bun.sleep(200);
  expect(updates(parent)).toHaveLength(1);
  await pan.send({ ids: [parent], text: "SLOW busy" });
  await pan.send({ ids, text: "FAST second job", callerId: parent });
  world.failNextSend.add(parent);
  await until(() => !world.failNextSend.has(parent));
  await Bun.sleep(200);
  expect(updates(parent)).toHaveLength(1);
  await pan.send({ ids: [parent], text: "FAST settle" });
  await until(() => updates(parent).length === 2);
  expect(updates(parent)[1]).toContain("claude heard: FAST second job");
  await pan.send({ ids, text: "CRASH", callerId: parent });
  await until(() => updates(parent).length === 3);
  expect(updates(parent)[2]).toContain("crashed");
});

test("an orchestrator keeps its limits after a restart and hands its workers over", async () => {
  const limits = { maxAgents: 1, allowedProfiles: ["codex"] };
  const first = host();
  const request = { cwd: "/work", text: "FAST boss", worktree: "none" as const, ...limits };
  const boss = await first.pan.orchestrate(request);
  await first.quit();
  const { pan, world, start, sent, updates, allow } = host({ home: first.config.home }, first);
  await pan.send({ ids: [boss.id], text: "FAST back" });
  const ask = async (profile: string, parentId: string) =>
    start("PERMIT", "/work", { agents: [{ profile }], parentId, worktree: "none" });
  await expect(ask("agy", boss.id)).rejects.toThrow("allowedProfiles");
  const worker = await ask("codex", boss.id);
  await expect(ask("codex", boss.id)).rejects.toThrow("maxAgents");
  await expect(ask("codex", worker.id)).rejects.toThrow("maxAgents");
  const next = await pan.handoff({ from: boss.id, to: "claude", instruction: "FAST go on" });
  expect(sent(next.id)[0]).toContain("claude heard: FAST boss");
  await expect(ask("codex", next.id)).rejects.toThrow("maxAgents");
  await allow(worker.id);
  await until(() => updates(next.id).some((text) => text.includes("PERMIT (allow)")));
  expect(updates(boss.id)).toEqual([]);
  await pan.release(next.id);
  expect(world.alive.has(worker.id)).toBe(false);
});

test("two windows keep each other's drafts, and a sent one stays gone", async () => {
  const home = tempHome();
  const save = async (tui: Awaited<ReturnType<typeof tuiPersistence>>, ids: string[]) => {
    const drafts = Object.fromEntries(ids.map((id) => [id, { ...EMPTY_DRAFT, text: id }]));
    await tui.saveStore({ ...tui.store, drafts });
  };
  const saved = async () => Object.keys((await tuiPersistence(home)).store.drafts ?? {});
  const [a, b] = [await tuiPersistence(home), await tuiPersistence(home)];
  await save(b, ["x"]);
  await save(a, ["y"]);
  expect((await saved()).toSorted()).toEqual(["x", "y"]);
  a.refreshDrafts({ y: { ...EMPTY_DRAFT, text: "y" } });
  await save(b, []);
  await save(a, ["x", "y"]);
  expect(await saved()).toEqual(["y"]);
});
