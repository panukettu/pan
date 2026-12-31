import { afterAll, afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test";

import { COMMANDS, takesId } from "../src/cli/commands.ts";
import { follow, startWatch } from "../src/cli/watch.ts";
import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import type {
  Item,
  Listener,
  PanClient,
  PanEvent,
  SessionDetail,
  SessionInfo,
} from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const { drivers, world } = fakeDrivers();
const pan = new Pan({ config: testConfig(tempHome()), drivers });

afterAll(async () => {
  await pan.dispose();
});

afterEach(() => {
  jest.useRealTimers();
  mock.restore();
});

async function labeled(promise: Promise<unknown>, label: string) {
  await promise;
  return label;
}

/** "done" when the watch ends within `ms`, else "waiting". */
async function outcome(done: Promise<undefined>, ms: number) {
  return Promise.race([labeled(done, "done"), labeled(Bun.sleep(ms), "waiting")]);
}

/** A client whose events the test emits by hand; `detail` may emit some while it "loads". */
function handClient(detail?: (emit: Listener) => SessionDetail) {
  const hand: { emit: Listener } = { emit: () => undefined };
  const client = {
    subscribe: (listener: Listener) => {
      hand.emit = listener;
      return () => undefined;
    },
    detail: async () => Promise.resolve(detail?.((e) => hand.emit(e))),
  } as unknown as PanClient;
  return { hand, client };
}

/** Everything written to stdout while the test runs, without ANSI codes. */
function captureStdout() {
  const chunks: string[] = [];
  spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  });
  return () => Bun.stripANSI(chunks.join(""));
}

const A = "claude:aaaaaaaa-0000-0000-0000-000000000000";
const B = "codex:bbbbbbbb-0000-0000-0000-000000000000";

function itemEvent(sessionId: string, item: Item): PanEvent {
  return { type: "item", sessionId, item };
}

function text(sessionId: string, id: string, kind: "user" | "assistant" | "reasoning", body = "") {
  return itemEvent(sessionId, { id, kind, text: body, at: 1 });
}

function delta(sessionId: string, itemId: string, body: string): PanEvent {
  return { type: "delta", sessionId, itemId, text: body };
}

function ended(sessionId: string): PanEvent {
  return { type: "turn", sessionId, phase: "ended", error: null };
}

/** Feed a bounded watch of `ids` these events and return what it printed. */
async function watched(ids: string[], events: PanEvent[]) {
  const printed = captureStdout();
  const { hand, client } = handClient();
  const watcher = startWatch(client, false);
  watcher.track(ids);
  for (const event of events) hand.emit(event);
  await watcher.done;
  return printed();
}

describe("watch output", () => {
  test("reasoning deltas stay out of the streamed reply", async () => {
    const printed = await watched(
      [A],
      [
        text(A, "r1", "reasoning"),
        delta(A, "r1", "let me think"),
        text(A, "m1", "assistant"),
        delta(A, "m1", "Hello"),
        delta(A, "m1", " world\n"),
        ended(A),
      ],
    );
    expect(printed).not.toContain("think");
    expect(printed).toStartWith("Hello world\n");
  });

  test("raw terminal escapes split across streamed deltas are stripped", async () => {
    const rawChunks: string[] = [];
    spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      rawChunks.push(String(chunk));
      return true;
    });
    const { hand, client } = handClient();
    const watcher = startWatch(client, false);
    watcher.track([A]);
    hand.emit(text(A, "m1", "assistant"));
    hand.emit(delta(A, "m1", "hi \u001B]52;c;"));
    hand.emit(delta(A, "m1", "YWJj\u0007\u001B[2Jthere\n"));
    hand.emit(ended(A));
    await watcher.done;
    const raw = rawChunks.join("");
    expect(raw).not.toContain("52;c;");
    expect(raw).not.toContain("YWJj");
    expect(raw).not.toContain("\u001B[2J");
    expect(raw).toStartWith("hi there\n");
  });

  test("a tool line after streamed text that didn't end its line starts on a new line", async () => {
    const tool: Item = {
      id: "t1",
      kind: "tool",
      name: "Bash",
      action: "run",
      summary: "ls",
      targets: ["ls"],
      status: "running",
      output: "",
      at: 1,
    };
    const printed = await watched(
      [A],
      [text(A, "m1", "assistant"), delta(A, "m1", "Looking"), itemEvent(A, tool), ended(A)],
    );
    expect(printed).toStartWith("Looking\n  … Bash ls\n");
  });

  test("several sessions stream whole lines, each prefixed with its session", async () => {
    const printed = await watched(
      [A, B],
      [
        text(A, "m1", "assistant"),
        text(B, "m2", "assistant"),
        delta(A, "m1", "Hel"),
        delta(B, "m2", "Hi "),
        delta(A, "m1", "lo\nsec"),
        delta(B, "m2", "there\n"),
        delta(A, "m1", "ond"),
        ended(A),
        ended(B),
      ],
    );
    expect(printed).toStartWith(
      "claude · aaaaaa │ Hello\ncodex · bbbbbb │ Hi there\nclaude · aaaaaa │ second\n",
    );
  });
});

function watchedSession() {
  return {
    id: A,
    provider: "claude",
    profile: "claude",
    nativeId: A.slice(7),
    title: "t",
    name: null,
    cwd: "/work",
    updatedAt: 1,
    lastMessage: "",
    state: "running",
    attached: true,
    busyElsewhere: false,
    groupId: null,
    parentId: null,
    model: null,
    effort: null,
    context: null,
    permissions: "ask",
    ephemeral: false,
    transcriptOnly: false,
    orchestrator: false,
    archived: false,
    status: "",
  } satisfies SessionInfo;
}

describe("show -f", () => {
  test("events that arrive while the transcript loads follow it, minus what it already shows", async () => {
    const session = watchedSession();
    const printed = captureStdout();
    const { client } = handClient((emit) => {
      // "Hel" streamed before the subscription; the snapshot is taken after "lo", before " world"
      emit(text(A, "u", "user", "make a plan"));
      emit({
        type: "plan",
        sessionId: A,
        itemId: "u",
        steps: [{ title: "Build", status: "running" }],
      });
      emit(delta(A, "m1", "lo"));
      emit(delta(A, "m1", " world"));
      return {
        session,
        items: [
          {
            id: "u",
            kind: "user",
            text: "make a plan",
            at: 1,
            plan: [{ title: "Build", status: "running" }],
          },
          { id: "m1", kind: "assistant", text: "Hello", at: 1 },
        ],
        prompts: [],
        commands: [],
        models: [],
      };
    });
    void follow(client, A);
    await until(() => printed().includes("world"), "the live delta");
    expect(printed().match(/make a plan/gu)).toHaveLength(1);
    expect(printed()).toEndWith("\nHello\n world");
  });
});

describe("new -w", () => {
  test("a turn that ends before start() returns is still seen", async () => {
    const watcher = startWatch(pan, false);
    const result = await pan.start({
      agents: [{ profile: "claude" }, { profile: "codex" }],
      cwd: "/work",
      text: "FAST",
    });
    watcher.track(result.sessions.map((s) => s.id));
    expect(await outcome(watcher.done, 1000)).toBe("done");
  });
});

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

describe("watch across reconnects", () => {
  test.each([true, false])("a permanent disconnect ends the watch (follow=%s)", async (follow) => {
    const printed = captureStdout();
    const { hand, client } = handClient();
    const watcher = startWatch(client, follow);
    watcher.track([A]);
    hand.emit({ type: "connection", state: "disconnected", reason: "version mismatch" });
    expect(await outcome(watcher.done, 200)).toBe("done");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(printed()).toContain("version mismatch");
  });

  test("a bounded watch waits through a reconnect and ends on the replayed turn end", async () => {
    const token = "watch-token";
    let server = serve(pan, 0, { token });
    const port = server.port ?? 0;
    const client = await connect({ url: `ws://127.0.0.1:${port}/ws`, token });
    const events: PanEvent[] = [];
    client.subscribe((e) => events.push(e));
    const watcher = startWatch(client, false);
    const result = await client.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "PERMIT x",
    });
    const id = result.sessions[0]?.id ?? "";
    watcher.track([id]);
    await until(() => events.some((e) => e.type === "prompt"), "the permission prompt");

    await server.stop(true);
    await until(() => events.some((e) => e.type === "connection"), "reconnecting");
    await pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
    server = serve(pan, port, { token });
    expect(await outcome(watcher.done, 3000)).toBe("done");
    expect(process.exitCode ?? 0).toBe(0);
    client.close();
    await server.stop(true);
  });

  test("a bounded watch exits 1 when a watched turn failed", async () => {
    const { hand, client } = handClient();
    const watcher = startWatch(client, false);
    watcher.track(["claude:x"]);
    hand.emit({ type: "turn", sessionId: "claude:x", phase: "ended", error: "model overloaded" });
    expect(await outcome(watcher.done, 200)).toBe("done");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  test("a bounded watch stops with exit code 1 when the reconnect lost events", async () => {
    const { hand, client } = handClient();
    const watcher = startWatch(client, false);
    watcher.track(["claude:x"]);
    hand.emit({ type: "connection", state: "reconnecting" });
    expect(await outcome(watcher.done, 50)).toBe("waiting");
    hand.emit({ type: "connection", state: "open", resync: true });
    expect(await outcome(watcher.done, 200)).toBe("done");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  test("a bounded watch gives up with exit code 1 after 30 s of reconnecting; reopening resets the wait", async () => {
    jest.useFakeTimers();
    const { hand, client } = handClient();
    const watcher = startWatch(client, false);
    watcher.track(["claude:x"]);
    hand.emit({ type: "connection", state: "reconnecting" });
    jest.advanceTimersByTime(20_000);
    hand.emit({ type: "connection", state: "open", resync: false });
    hand.emit({ type: "connection", state: "reconnecting" });
    jest.advanceTimersByTime(29_999);
    expect(process.exitCode ?? 0).toBe(0);
    jest.advanceTimersByTime(1);
    expect(process.exitCode).toBe(1);
    await watcher.done;
    process.exitCode = 0;
  });
});

describe("id prefixes", () => {
  test("commands with an ID argument resolve prefixes", () => {
    const withId = Object.entries(COMMANDS)
      .filter(([, c]) => takesId(c))
      .map(([name]) => name);
    expect(withId).toEqual([
      "show",
      "open",
      "stop",
      "model",
      "effort",
      "perm",
      "allow",
      "run",
      "rename",
      "release",
      "answer",
      "handoff",
      "consult",
    ]);
  });
});

test("watch prints the prompt once through live plan updates", async () => {
  const output = captureStdout();
  const watcher = startWatch(pan, false);
  const text = "SLOW check whether the parser handles this unique-marker";
  const { sessions } = await pan.start({ agents: [{ profile: "codex" }], cwd: "/work", text });
  const id = sessions[0]!.id;
  watcher.track([id]);
  const sink = world.sinks.get(id)!;
  sink({ type: "plan", steps: [{ title: "Check", status: "running" }] });
  sink({ type: "plan", steps: [{ title: "Check", status: "done" }] });
  await watcher.done;
  expect(output().match(/unique-marker/gu)).toHaveLength(1);
  expect((await pan.detail(id)).items[0]).toMatchObject({
    plan: [{ title: "Check", status: "done" }],
  });
});
