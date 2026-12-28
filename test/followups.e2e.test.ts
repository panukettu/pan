import { afterAll, beforeAll, expect, test } from "bun:test";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import type { PanClient, PanEvent } from "../src/types.ts";
import { fakeDrivers, pauseOpen, tempHome, testConfig } from "./fake-driver.ts";
import { until } from "./fakes/harness.ts";

const { world, drivers } = fakeDrivers();
const pan = new Pan({ config: testConfig(tempHome()), drivers });
const token = "follow-ups";
const server = serve(pan, 0, { token });
const endpoint = { url: `ws://127.0.0.1:${server.port}/ws`, token };
const events: PanEvent[] = [];
let client: PanClient;
let peer: PanClient;

beforeAll(async () => {
  client = await connect(endpoint);
  peer = await connect(endpoint);
  peer.subscribe((event) => events.push(event));
});

afterAll(async () => {
  client.close();
  peer.close();
  await server.stop(true);
  await pan.dispose();
});

async function start(text = "PERMIT") {
  const { sessions } = await client.start({ agents: [{ profile: "claude" }], cwd: "/work", text });
  const id = sessions[0]!.id;
  if (text === "PERMIT") {
    await until(() =>
      events.some((event) => event.type === "prompt" && event.prompt.sessionId === id),
    );
  }
  return id;
}

function sent(id: string) {
  return world.sent.filter((s) => `${s.provider}:${s.nativeId}` === id).map((s) => s.text);
}

async function queue(id: string, text: string) {
  await client.send({ ids: [id], text, delivery: "queue" });
}

async function allow(id: string) {
  await client.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
}

test("two clients see and change waiting follow-ups before the provider receives them", async () => {
  const id = await start();
  const images = ["/one.png", "/two.jpg"];
  await client.send({ ids: [id], text: "original", images, delivery: "steer" });
  await Promise.all([queue(id, "FAST first"), queue(id, "remove me")]);
  expect(sent(id)).toEqual(["PERMIT"]);
  const detail = await peer.detail(id);
  expect(detail.items.filter((item) => item.kind === "user")).toHaveLength(1);
  const [original, first, last] = detail.followups!.messages;
  await peer.updateQueue({ id, action: "edit", messageId: original!.id, text: "edited" });
  await peer.updateQueue({ id, action: "up", messageId: first!.id });
  await peer.updateQueue({ id, action: "remove", messageId: last!.id });
  await expect(client.updateQueue({ id, action: "remove", messageId: last!.id })).rejects.toThrow(
    "no longer queued",
  );
  await allow(id);
  await until(() => sent(id).length === 3);
  expect(sent(id)).toEqual(["PERMIT", "FAST first", "edited"]);
  expect(world.sent.at(-1)?.images).toEqual(images);
  await until(() =>
    events.some((e) => e.type === "delta" && e.sessionId === id && e.text === "edited"),
  );
  expect((await client.detail(id)).followups?.messages).toEqual([]);
});

test("a queued message can join the running turn, and one the provider refuses goes back to its place", async () => {
  const id = await start();
  world.steers = true;
  try {
    for (const text of ["first", "second", "third"]) {
      await queue(id, text);
    }
    const [first, second] = (await client.detail(id)).followups!.messages;
    world.failNextSend.add(id);
    await expect(
      client.updateQueue({ id, action: "steer", messageId: second!.id }),
    ).rejects.toThrow("send failed");
    const kept = (await peer.detail(id)).followups!;
    expect(kept.messages.map((m) => m.text)).toEqual(["first", "second", "third"]);
    expect(kept.paused).toContain("send failed");
    await client.updateQueue({ id, action: "steer", messageId: first!.id });
    expect(sent(id)).toEqual(["PERMIT", "first"]);
    expect((await peer.detail(id)).followups!.messages.map((m) => m.text)).toEqual([
      "second",
      "third",
    ]);
  } finally {
    world.steers = false;
  }
  await expect(client.updateQueue({ id, action: "steer", messageId: "x" })).rejects.toThrow(
    "no running turn to steer",
  );
  await client.release(id);
});

test("interrupt pauses pending work until resumed, release retires it even on reattach", async () => {
  const id = await start();
  await queue(id, "PERMIT next");
  await queue(id, "never run");
  await client.interrupt(id);
  expect((await peer.detail(id)).followups?.paused).toContain("interrupt");
  expect(sent(id)).toEqual(["PERMIT"]);
  await peer.updateQueue({ id, action: "resume" });
  await until(() => sent(id).length === 2);
  await client.release(id);
  await queue(id, "FAST reattach");
  expect(sent(id)).toEqual(["PERMIT", "PERMIT next", "FAST reattach"]);
  expect((await client.detail(id)).followups?.messages).toEqual([]);
});

test("rejected dispatch keeps the failed head and stops the tail until explicit retry", async () => {
  const id = await start();
  await queue(id, "FAST retry");
  await queue(id, "FAST last");
  world.failNextSend.add(id);
  await allow(id);
  await until(() =>
    events.some(
      (e) =>
        e.type === "followups" && e.sessionId === id && e.followups.paused?.includes("send failed"),
    ),
  );
  expect(sent(id)).toEqual(["PERMIT"]);
  expect((await client.detail(id)).followups?.messages.map((m) => m.text)).toEqual([
    "FAST retry",
    "FAST last",
  ]);
  await client.updateQueue({ id, action: "resume" });
  await until(() => sent(id).length === 3);
  expect(sent(id)).toEqual(["PERMIT", "FAST retry", "FAST last"]);
});

test("a failed turn pauses remaining work and does not replay the delivered message", async () => {
  const id = await start();
  await queue(id, "FAST next");
  world.sinks.get(id)!({ type: "turn", phase: "ended", error: "provider failed" });
  expect((await peer.detail(id)).followups?.paused).toBe("provider failed");
  await queue(id, "FAST later");
  expect(sent(id)).toEqual(["PERMIT"]);
  await client.updateQueue({ id, action: "resume" });
  await until(() => sent(id).length === 3);
  expect(sent(id)).toEqual(["PERMIT", "FAST next", "FAST later"]);
});

test("simultaneous idle sends reserve one turn, even when it finishes inside send", async () => {
  const id = await start("FAST initial");
  await Promise.all([queue(id, "PERMIT"), queue(id, "FAST one"), queue(id, "FAST two")]);
  expect(sent(id)).toEqual(["FAST initial", "PERMIT"]);
  await until(() => events.some((e) => e.type === "prompt" && e.prompt.sessionId === id));
  await allow(id);
  await until(() => sent(id).length === 4);
  expect(sent(id)).toEqual(["FAST initial", "PERMIT", "FAST one", "FAST two"]);
});

test("an interrupt holds submissions made before a provider acknowledges cancellation as success", async () => {
  const fake = fakeDrivers();
  const { open } = fake.drivers.agy;
  fake.drivers.agy.open = async (options, sink) => {
    const handle = await open(options, sink);
    handle.interrupt = async () => {};
    return handle;
  };
  const core = new Pan({ config: testConfig(tempHome()), drivers: fake.drivers });
  try {
    const { sessions } = await core.start({
      agents: [{ profile: "agy" }],
      cwd: "/work",
      text: "PERMIT",
    });
    const id = sessions[0]!.id;
    await core.interrupt(id);
    await core.send({ ids: [id], delivery: "queue", text: "FAST later" });
    fake.world.sinks.get(id)!({ type: "turn", phase: "ended", error: null });
    expect((await core.detail(id)).followups?.paused).toBe("interrupted");
    expect(fake.world.sent.map((s) => s.text)).toEqual(["PERMIT"]);
    await core.updateQueue({ id, action: "resume" });
    expect(fake.world.sent.map((s) => s.text)).toEqual(["PERMIT", "FAST later"]);
  } finally {
    await core.dispose();
  }
});

test("a worker update still reaches its parent after a queued user turn", async () => {
  const id = await start();
  await queue(id, "PERMIT second");
  await client.start({
    agents: [{ profile: "agy" }],
    cwd: "/work",
    text: "FAST child",
    parentId: id,
  });
  await allow(id);
  await until(() =>
    events.some((e) => e.type === "prompt" && e.prompt.sessionId === id && e.prompt.id === "p2"),
  );
  expect(sent(id)).toEqual(["PERMIT", "PERMIT second"]);
  await client.answer({ sessionId: id, promptId: "p2", optionId: "allow" });
  await until(() => sent(id).length === 3);
  expect(sent(id)[2]).toContain("agy heard: FAST child");
});

async function unsentNotices(id: string) {
  const { items } = await client.detail(id);
  return items.filter((item) => item.kind === "notice").map((item) => item.text);
}

test("a process exit keeps queued text in the transcript, never resends it, and a release drops it", async () => {
  const id = await start();
  await client.send({ ids: [id], text: "lost\nwork", images: ["/one.png"], delivery: "queue" });
  await queue(id, "lost too");
  world.sinks.get(id)!({ type: "exit", error: "crash" });
  const lost = [expect.stringMatching(/1\. lost\nwork\nimage: \/one\.png\n\n2\. lost too$/u)];
  expect(await unsentNotices(id)).toEqual(lost);
  await queue(id, "FAST new process");
  expect(sent(id)).toEqual(["PERMIT", "FAST new process"]);
  expect((await client.detail(id)).followups?.messages).toEqual([]);
  expect(await unsentNotices(id)).toEqual(lost);
  await queue(id, "PERMIT again");
  await queue(id, "dropped on purpose");
  await client.release(id);
  expect(await unsentNotices(id)).toEqual(lost);
});

function gatedSend() {
  const { drivers, world } = fakeDrivers();
  const { open } = drivers.claude;
  let entered!: () => void;
  const received = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let proceed!: () => void;
  const gate = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  drivers.claude.open = async (opts, sink) => {
    const handle = await open(opts, sink);
    const send = handle.send.bind(handle);
    handle.interrupt = async () => {};
    handle.send = async (input) => {
      if (input.text === "FAST blocked") {
        entered();
        await gate;
      }
      await send(input);
    };
    return handle;
  };
  const core = new Pan({ config: testConfig(tempHome()), drivers });
  return { core, world, received, proceed };
}

test("concurrent submissions can queue and edit while the first send awaits provider acceptance", async () => {
  const { core, world, proceed } = gatedSend();
  try {
    const { sessions } = await core.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "FAST initial",
    });
    const id = sessions[0]!.id;
    const first = core.send({ ids: [id], delivery: "queue", text: "FAST blocked" });
    await core.send({ ids: [id], delivery: "queue", text: "after" });
    expect(world.sent.map((s) => s.text)).toEqual(["FAST initial"]);
    const message = (await core.detail(id)).followups!.messages[0]!;
    await core.updateQueue({ id, action: "edit", messageId: message.id, text: "FAST final" });
    proceed();
    await first;
    await until(() => world.sent.length === 3);
    expect(world.sent.map((s) => s.text)).toEqual(["FAST initial", "FAST blocked", "FAST final"]);
  } finally {
    proceed();
    await core.dispose();
  }
});

test("a queued message the process never confirmed is kept too", async () => {
  const { core, world, received, proceed } = gatedSend();
  let asked = false;
  core.subscribe((event) => {
    asked ||= event.type === "prompt";
  });
  try {
    const { sessions } = await core.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "PERMIT",
    });
    const id = sessions[0]!.id;
    await until(() => asked);
    await core.send({ ids: [id], delivery: "queue", text: "FAST blocked" });
    await core.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
    await received;
    world.sinks.get(id)!({ type: "exit", error: "crash" });
    const { items } = await core.detail(id);
    expect(items.at(-1)).toMatchObject({ kind: "notice", level: "error" });
    expect(JSON.stringify(items.at(-1))).toContain("1. FAST blocked");
  } finally {
    proceed();
    await core.dispose();
  }
});

test("a standalone prompt holds queued work until the provider resolves it", async () => {
  const id = await start("FAST initial");
  const sink = world.sinks.get(id)!;
  sink({
    type: "prompt",
    prompt: { id: "p", kind: "question", title: "Next?", detail: "", options: [], at: Date.now() },
  });
  await queue(id, "FAST next");
  expect(sent(id)).toEqual(["FAST initial"]);
  sink({ type: "prompt_resolved", promptId: "p" });
  await until(() => sent(id).length === 2);
  expect(sent(id)).toEqual(["FAST initial", "FAST next"]);
});

test("a follow-up during group startup waits for the selected agent's first prompt", async () => {
  const gate = pauseOpen(drivers.agy);
  let id = "";
  const off = pan.subscribe((e) => {
    if (e.type === "session" && e.session.provider === "codex") id = e.session.id;
  });
  const starting = pan.start({
    agents: [{ profile: "codex" }, { profile: "agy" }],
    cwd: "/work",
    text: "FAST initial",
  });
  try {
    await gate.opening;
    await until(() => Boolean(id));
    await queue(id, "FAST later");
    expect(sent(id)).toEqual([]);
    expect((await client.detail(id)).session.state).toBe("starting");
    gate.resume();
    await starting;
    await until(() => sent(id).length === 2);
    expect(sent(id)).toEqual(["FAST initial", "FAST later"]);
  } finally {
    off();
    gate.resume();
    await starting;
  }
});

async function blockedDirectSend() {
  const { core, world, received, proceed } = gatedSend();
  const { sessions } = await core.start({
    agents: [{ profile: "claude" }],
    cwd: "/work",
    text: "FAST first",
  });
  const id = sessions[0]!.id;
  const blocked = core.send({ ids: [id], text: "FAST blocked" });
  await received;
  return { core, world, proceed, blocked, id };
}

test("a rejected direct send preserves the interrupt on another starting turn", async () => {
  const { core, world, proceed, blocked, id } = await blockedDirectSend();
  try {
    await core.interrupt(id);
    await expect(core.send({ ids: [id], text: "BADSEND" })).rejects.toThrow("send failed");
    await core.send({ ids: [id], text: "FAST later", delivery: "queue" });
    expect(world.sent.map((s) => s.text)).toEqual(["FAST first"]);
    proceed();
    await blocked;
    expect((await core.detail(id)).followups?.paused).toBe("interrupted");
  } finally {
    proceed();
    await core.dispose();
  }
});

test("a fast parallel turn cannot drain the queue ahead of an earlier unaccepted send", async () => {
  const { core, world, proceed, blocked, id } = await blockedDirectSend();
  try {
    await core.send({ ids: [id], text: "FAST later", delivery: "queue" });
    await core.send({ ids: [id], text: "FAST parallel" });
    expect(world.sent.map((s) => s.text)).toEqual(["FAST first", "FAST parallel"]);
    proceed();
    await blocked;
    await until(() => world.sent.length === 4);
    expect(world.sent.map((s) => s.text).slice(-2)).toEqual(["FAST blocked", "FAST later"]);
  } finally {
    proceed();
    await core.dispose();
  }
});

test("a failed direct send pauses waiting follow-ups with the provider's error message", async () => {
  const { core, world, proceed, blocked, id } = await blockedDirectSend();
  try {
    await core.send({ ids: [id], text: "later", delivery: "queue" });
    world.failNextSend.add(id);
    proceed();
    await expect(blocked).rejects.toThrow("send failed");
    expect((await core.detail(id)).followups?.paused).toBe("send failed");
    expect(world.sent.map((s) => s.text)).toEqual(["FAST first"]);
  } finally {
    proceed();
    await core.dispose();
  }
});

test("accepting the initial input before the provider reports turn start keeps follow-ups queued", async () => {
  const { drivers, world } = fakeDrivers();
  const { open } = drivers.claude;
  let begin!: () => Promise<void>;
  drivers.claude.open = async (opts, sink) => {
    const handle = await open(opts, sink);
    const send = handle.send.bind(handle);
    handle.send = async (input) => {
      if (input.text === "FAST first") {
        begin = async () => send(input);
        return;
      }
      await send(input);
    };
    return handle;
  };
  const core = new Pan({ config: testConfig(tempHome()), drivers });
  try {
    const { sessions } = await core.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "FAST first",
    });
    const ids = [sessions[0]!.id];
    await core.send({ ids, text: "FAST later", delivery: "queue" });
    expect(world.sent).toHaveLength(0);
    await begin();
    await until(() => world.sent.length === 2);
    expect(world.sent.map((s) => s.text)).toEqual(["FAST first", "FAST later"]);
  } finally {
    await core.dispose();
  }
});

test("queued messages apply each sender's reply style in delivery order", async () => {
  const id = await start();
  const ids = [id];
  const short = "FAST outline the changes";
  const detailed = "FAST explain each change";
  await client.send({ ids, text: short, delivery: "queue", agentOutput: "compact" });
  await peer.send({ ids, text: detailed, delivery: "queue", agentOutput: "default" });
  const queued = (await peer.detail(id)).followups!.messages;
  expect(queued.map((message) => message.text)).toEqual([short, detailed]);
  await allow(id);
  await until(() => sent(id).length === 3);
  expect(sent(id)[1]).toContain("until cancelled");
  expect(sent(id)[1]).toContain("ISO 24495-1:2023");
  expect(sent(id)[2]).toContain("Stop applying");
});
