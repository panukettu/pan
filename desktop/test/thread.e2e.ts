import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import type { DriverSink, Item, ToolItem } from "../../src/types.ts";
import { fakeDrivers, type FakeWorld } from "../../test/fake-driver.ts";
import { pressMacOpt, withDesk } from "./harness.ts";

const reply = "# report\n\nfound **mint** here\n\n```ts\nconst count = 8\n```";

function call(index: number): ToolItem {
  const name = `src/file-${index}.ts`;
  return {
    id: name,
    at: Date.now(),
    kind: "tool",
    name: "Read",
    action: "read",
    targets: [name],
    summary: name,
    status: index === 4 ? "failed" : "done",
    output:
      index === 4 ? "start\n1\n2\n3\nsecret detail\n5\n6\n7\nend of failure" : `output ${index}`,
  };
}

async function openThread(page: Page, pan: Pan, at = Date.now()) {
  const items: Item[] = [
    { id: "u", kind: "user", text: "mint here\n" + "line\n".repeat(75), at },
    { id: "r1", kind: "reasoning", text: "earlier thought", at },
    { id: "r2", kind: "reasoning", text: "final thought", at },
    ...Array.from({ length: 8 }, (_, index) => call(index)),
    { id: "a", kind: "assistant", text: reply, at: at + 120_000 },
  ];
  const detail = pan.detail.bind(pan);
  pan.detail = async (id) => {
    const data = await detail(id);
    return data.session.profile === "codex" ? { ...data, items } : data;
  };
  const message = page.getByRole("textbox", { name: "message" });
  await message.fill("FAST");
  await message.press("Enter");
  await page.getByText("final thought", { exact: false }).waitFor();
  await message.fill("draft");
  return message;
}

test("message and reply divider show their own local times aligned on the right", async () => {
  await withDesk(async (page, pan) => {
    const at = await page.evaluate(() => new Date(2026, 5, 15, 9, 7, 3).getTime());
    await openThread(page, pan, at);
    const rows = page.locator(".thread-history .user, .thread-author");
    expect(await rows.locator("time").allInnerTexts()).toEqual(["09:07:03", "09:09:03"]);
    for (const row of await rows.all()) {
      const bounds = await row.boundingBox();
      const stamp = await row.locator("time").boundingBox();
      const gap = bounds!.x + bounds!.width - stamp!.x - stamp!.width;
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThan(12);
    }
  });
}, 15000);

test("find in rendered text, leave at the match and jump back to streamed output", async () => {
  await withDesk(async (page, pan) => {
    const message = await openThread(page, pan);
    await page.getByRole("heading", { name: "report" }).waitFor();
    await message.press("Meta+f");
    const find = page.getByRole("searchbox", { name: "find in transcript" });
    await find.fill("MINT here");
    await page.getByText("1/2", { exact: true }).waitFor();
    await find.press("Enter");
    await page.getByText("2/2", { exact: true }).waitFor();
    await find.press("Shift+Enter");
    await page.getByText("1/2", { exact: true }).waitFor();
    await find.press("ArrowUp");
    await find.press("Escape");
    const jump = page.getByRole("button", { name: "jump to latest" });
    await jump.waitFor();
    const [session] = await pan.sessions();
    await pan.send({ ids: [session!.id], text: "new output" });
    await jump.getByText("new output").waitFor();
    await jump.click();
    await jump.waitFor({ state: "hidden" });
    expect(await message.inputValue()).toBe("draft");
  });
}, 15000);

test("streamed output leaves my scroll position alone while find is open", async () => {
  await withDesk(async (page, pan) => {
    const message = await openThread(page, pan);
    await page.getByRole("heading", { name: "report" }).waitFor();
    await message.press("Meta+f");
    await page.getByRole("searchbox", { name: "find in transcript" }).fill("MINT here");
    await page.getByText("1/2", { exact: true }).waitFor();
    const log = page.locator(".thread-scroll");
    await log.evaluate((node) => {
      node.scrollTop = 0;
    });
    const [session] = await pan.sessions();
    await pan.send({ ids: [session!.id], text: "FAST more" });
    await log.getByText("codex heard: FAST more").waitFor();
    await page.evaluate(async () => new Promise(requestAnimationFrame));
    expect(await log.evaluate((node) => node.scrollTop)).toBe(0);
    await page.getByText("1/2", { exact: true }).waitFor();
  });
}, 15000);

test("folded work, hidden failures, timeline navigation and details", async () => {
  await withDesk(async (page, pan) => {
    const message = await openThread(page, pan);
    await page.getByText("explored 8 files").waitFor();
    await page.getByText(/end of failure/).waitFor();
    expect(await page.getByText(/secret detail/).isVisible()).toBe(false);
    await message.press("Meta+e");
    await page.getByText("earlier thought").waitFor();
    await page.getByText(/secret detail/).waitFor();
    await message.press("Meta+e");
    await message.press("Alt+t");
    const timeline = page.getByRole("region", { name: "timeline" });
    const selected = timeline.locator('[aria-current="true"]');
    await timeline.getByText("8 tool calls").waitFor();
    await timeline.getByText("1 failed").waitFor();
    await page.keyboard.press("e");
    await timeline.getByText("4 more calls").waitFor();
    await timeline.getByText("1 failed").waitFor();
    await page.keyboard.press("Home");
    expect(await selected.innerText()).toContain("mint here");
    await page.keyboard.press("End");
    for (const key of ["k", "ArrowUp", "k", "Enter", "j", "j", "Enter"]) {
      await page.keyboard.press(key);
    }
    expect(await selected.innerText()).toContain("file-4.ts");
    await timeline.getByText(/secret detail/).waitFor();
    await page.keyboard.press("e");
    expect(await selected.innerText()).toContain("8 tool calls");
    await page.keyboard.press("Enter");
    await timeline.getByText("src/file-4.ts").waitFor();
    await page.keyboard.press("Escape");
    await timeline.waitFor({ state: "hidden" });
    expect(await message.inputValue()).toBe("draft");
  });
}, 15000);

test("request shortcuts answer the selected prompt and leave the draft alone", async () => {
  await withDesk(async (page) => {
    const message = page.getByRole("textbox", { name: "message" });
    for (const [key, option] of [
      ["Control+y", "allow"],
      ["Control+n", "deny"],
    ] as const) {
      await message.fill("PERMIT " + option);
      await message.press("Enter");
      await page.getByRole("button", { name: option, exact: true }).waitFor();
      await message.fill("later");
      await message.press(key);
      await page.getByText(`codex heard: PERMIT ${option} (${option})`).waitFor();
      expect(await message.inputValue()).toBe("later");
    }
  });
}, 15000);

test("copy original Markdown, a code fence body and a numbered reply", async () => {
  await withDesk(async (page, pan) => {
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, "writeText", {
        value: async (value: string) => {
          document.body.dataset["clipboard"] = value;
        },
      });
    });
    const message = await openThread(page, pan);
    await page.getByText("report", { exact: true }).dblclick();
    await page.waitForFunction(() => document.body.dataset["clipboard"] === "report");
    await page.getByRole("button", { name: "copy code" }).click();
    await page.waitForFunction(() => document.body.dataset["clipboard"] === "const count = 8");
    await message.press("Alt+t");
    await pressMacOpt(page, "KeyC");
    await page.waitForFunction((text) => document.body.dataset["clipboard"] === text, reply);
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await page
      .locator(".thread-step-body")
      .getByText(/^mint here\s+line/)
      .click();
    await page.keyboard.press("Alt+c");
    await page.waitForFunction(
      (text) => document.body.dataset["clipboard"] === text,
      "mint here\n" + "line\n".repeat(75),
    );
    await page.keyboard.press("Escape");
    await message.fill("latest **reply**");
    await message.press("Enter");
    await page.getByRole("article").getByText("codex heard: latest reply").waitFor();
    await page.getByText("idle", { exact: true }).waitFor();
    await message.press("Meta+Shift+c");
    await page.waitForFunction(
      () => document.body.dataset["clipboard"] === "codex heard: latest **reply**",
    );
    await message.fill("/copy 2");
    await message.press("Enter");
    await page.waitForFunction((text) => document.body.dataset["clipboard"] === text, reply);
  });
}, 15000);

test("the timeline pages through a long step, pins it during updates and End follows", async () => {
  await withDesk(async (page, pan) => {
    const message = await openThread(page, pan);
    await message.press("Alt+t");
    const timeline = page.getByRole("region", { name: "timeline" });
    const selected = timeline.locator('[aria-current="true"]');
    await timeline.waitFor();
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await page.keyboard.press("PageDown");
    const body = timeline.getByText(/^mint here\s+line/);
    const top = (await body.boundingBox())!.y;
    await page.keyboard.press("PageUp");
    expect((await body.boundingBox())!.y).toBeGreaterThan(top);
    const [session] = await pan.sessions();
    await pan.send({ ids: [session!.id], text: "FAST one" });
    await timeline.getByText("codex heard: FAST one").waitFor();
    expect(await selected.innerText()).toContain("mint here");
    await page.keyboard.press("End");
    const close = timeline.getByRole("button", { name: "close timeline" });
    await close.focus();
    await pan.send({ ids: [session!.id], text: "FAST two" });
    await selected.getByText("codex heard: FAST two").waitFor();
    expect(await close.evaluate((button) => button.matches(":focus"))).toBe(true);
    await page.keyboard.press("Control+c");
    await timeline.waitFor({ state: "hidden" });
    await page.waitForFunction(() => !document.querySelector('[aria-label="jump to latest"]'));
  });
}, 15000);

test("the composer pages the transcript, reaches both ends and leaves its draft and caret alone", async () => {
  await withDesk(async (page, pan) => {
    const items: Item[] = chapters(120, 100);
    items[0] = { id: "first", kind: "user", text: "original request", at: 1 };
    await openChapters(page, pan, items);
    const log = page.locator(".thread-scroll");
    const top = async () => log.evaluate((node) => node.scrollTop);
    const message = page.getByRole("textbox", { name: "message" });
    await message.fill("a draft");
    await message.press("ArrowLeft");
    const end = await top();
    await message.press("PageUp");
    const up = await top();
    expect(up).toBeLessThan(end - 100);
    await message.press("PageDown");
    expect(await top()).toBeGreaterThan(up + 100);
    await message.press("Home");
    await log.getByText("original request", { exact: true }).waitFor();
    expect(await top()).toBe(0);
    await message.press("End");
    await waitForLatest(page);
    expect(await message.inputValue()).toBe("a draft");
    expect(await message.evaluate((node) => (node as HTMLTextAreaElement).selectionStart)).toBe(6);
    const find = page.getByRole("searchbox", { name: "find in transcript" });
    await message.press("Meta+f");
    await find.press("PageUp");
    await waitForLatest(page);
  });
}, 15000);

test("streamed output refreshes find a few times a second and ends on the full count", async () => {
  const { drivers } = fakeDrivers();
  const { open } = drivers.codex;
  let emit!: DriverSink;
  drivers.codex.open = async (opts, sink) => {
    emit = sink;
    return open(opts, sink);
  };
  await withDesk(async (page) => {
    await sendMarkdown(page, "FAST hello");
    await page.getByText("codex heard: FAST hello").waitFor();
    await page.keyboard.press("Meta+f");
    await page.evaluate(() => {
      const wide = window as unknown as { scans: number };
      const set = CSS.highlights.set.bind(CSS.highlights);
      wide.scans = 0;
      CSS.highlights.set = (name, highlight) => {
        wide.scans += name === "thread-matches" ? 1 : 0;
        return set(name, highlight);
      };
    });
    const scans = async () => page.evaluate(() => (window as unknown as { scans: number }).scans);
    await page.getByRole("searchbox", { name: "find in transcript" }).fill("mint");
    expect(await scans()).toBe(1);
    emit({ type: "item", item: { kind: "assistant", text: "", id: "s", at: Date.now() } });
    for (let word = 0; word < 40; word += 1) {
      emit({ type: "delta", itemId: "s", text: "mint " });
      await Bun.sleep(25);
    }
    await page.getByText(/^\d+\/40$/u).waitFor();
    const total = await scans();
    expect(total).toBeLessThan(12);
  }, drivers);
}, 15000);

test("search only includes disclosed output and doesn't answer a hidden permission", async () => {
  await withDesk(async (page, pan) => {
    const message = await openThread(page, pan);
    await message.press("Meta+f");
    const find = page.getByRole("searchbox", { name: "find in transcript" });
    await find.fill("secret detail");
    await page.getByText("0/0", { exact: true }).waitFor();
    await find.press("Meta+e");
    await page.getByText("1/1", { exact: true }).waitFor();
    const [session] = await pan.sessions();
    await pan.send({ ids: [session!.id], text: "PERMIT" });
    await page.getByRole("button", { name: "1 waiting" }).waitFor();
    await find.press("Control+y");
    await find.press("Escape");
    await page.getByRole("button", { name: "deny", exact: true }).click();
    await page.getByText("codex heard: PERMIT (deny)").waitFor();
    await page.getByRole("button", { name: "jump to latest" }).click();
    await page.getByRole("button", { name: "jump to latest" }).waitFor({ state: "hidden" });
    await message.fill("long\n".repeat(12));
    await page.waitForFunction(
      () =>
        document.querySelector(".messages footer")!.getBoundingClientRect().bottom <=
        document.querySelector(".scroll")!.getBoundingClientRect().bottom,
    );
    expect(await page.getByRole("button", { name: "jump to latest" }).isVisible()).toBe(false);
  });
}, 15000);

test("returning from find keeps a question draft and sends a free-text answer", async () => {
  await withDesk(async (page, pan) => {
    const detail = pan.detail.bind(pan);
    pan.detail = async (id) => {
      const session = await detail(id);
      return {
        ...session,
        prompts: session.prompts.map((prompt) => ({
          ...prompt,
          kind: "question" as const,
          title: "Which folder?",
          detail: "",
          options: [],
        })),
      };
    };
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "PERMIT" });
    await page.getByRole("button", { name: "1 waiting" }).click();
    const answer = page.getByRole("textbox", { name: "answer" });
    await answer.fill("garden");
    await page
      .locator(".messages footer")
      .getByText(/^[1-9]\d*s$/u)
      .waitFor();
    await answer.press("Meta+f");
    await page.getByRole("searchbox", { name: "find in transcript" }).press("Escape");
    expect(await answer.inputValue()).toBe("garden");
    await answer.press("Enter");
    await page.getByText("claude heard: PERMIT (text)").waitFor();
  });
}, 15000);

test("timeline follows the session selection and expansion stays with its session", async () => {
  await withDesk(async (page, pan) => {
    const message = await openThread(page, pan);
    await message.press("Meta+e");
    await message.press("Alt+t");
    const timeline = page.getByRole("region", { name: "timeline" });
    await timeline.waitFor();
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "FAST next" });
    await page.getByRole("navigation").getByText("title claude").click();
    await timeline.locator('[aria-current="true"]').getByText("claude heard: FAST next").waitFor();
    await page.keyboard.press("Meta+[");
    await timeline.locator('[aria-current="true"]').getByText("report").waitFor();
    await page.keyboard.press("Escape");
    await page.getByText("earlier thought").waitFor();
    expect(await message.inputValue()).toBe("draft");
  });
}, 15000);

test("overlays and timeline commands cannot answer obscured requests", async () => {
  await withDesk(async (page, pan) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("PERMIT");
    await input.press("Enter");
    const deny = page.getByRole("button", { name: "deny", exact: true });
    await deny.waitFor();
    await page.setViewportSize({ width: 1152, height: 500 });
    await page.getByRole("button", { name: "files", exact: true }).click();
    await page
      .getByRole("region", { name: "working folder" })
      .getByText("studio")
      .first()
      .waitFor();
    await page.keyboard.press("Control+y");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 540, height: 640 });
    await page.locator("main[inert]").waitFor();
    await page.keyboard.press("Control+y");
    await page.keyboard.press("Escape");
    await page.locator("main:not([inert])").waitFor();
    await page.keyboard.press("Alt+t");
    await page.locator(".thread-prompts[hidden]").waitFor({ state: "attached" });
    expect(await pan.pending()).toHaveLength(1);
    await input.fill("/1");
    await input.press("Enter");
    await page.getByText("show the request before answering").waitFor();
    expect(await pan.pending()).toHaveLength(1);
    await page.keyboard.press("Control+g");
    await deny.click();
    await page.getByText("codex heard: PERMIT (deny)").waitFor();
  });
}, 15000);

test("the timeline keeps an inspected call visible as a run grows", async () => {
  const { drivers } = fakeDrivers();
  const open = drivers.codex.open;
  let emit: DriverSink;
  drivers.codex.open = async (opts, sink) => {
    emit = sink;
    return open(opts, sink);
  };
  await withDesk(async (page) => {
    const message = page.getByRole("textbox", { name: "message" });
    await message.fill("FAST read");
    await message.press("Enter");
    await page.getByText("codex heard: FAST read").waitFor();
    for (let i = 0; i < 6; i += 1) emit({ type: "item", item: call(i) });
    await message.press("Alt+t");
    const timeline = page.getByRole("region", { name: "timeline" });
    await timeline.getByText("6 tool calls").click();
    await timeline.getByText("src/file-4.ts").click();
    const details = timeline.getByText(/secret detail/);
    await details.waitFor();
    await page.keyboard.press("e");
    expect(await details.isVisible()).toBe(true);
    emit({ type: "item", item: call(6) });
    await timeline.getByText("src/file-6.ts").waitFor();
    expect(await details.isVisible()).toBe(true);
    await page.keyboard.press("Home");
    expect(await timeline.getByText("src/file-4.ts").isVisible()).toBe(true);
  }, drivers);
}, 15000);

test("user and assistant Markdown render safe tables, tasks, nested styles and searchable text", async () => {
  await withDesk(async (page) => {
    const input = page.getByRole("textbox", { name: "message" });
    await input.fill(
      "VERBATIM notes\n\n| key | state |\n| --- | --- |\n| mint | **fresh** |\n\n- [x] ~~done~~\n- **a *hint***\n\n<img src=x onerror=alert(1)>\n\n![example](https://example.org/a.png)",
    );
    await input.press("Enter");
    const history = page.locator(".thread-history");
    await history.getByRole("table").nth(1).waitFor();
    expect(await history.locator("td strong").allTextContents()).toEqual(["fresh", "fresh"]);
    expect(await history.locator("li del").count()).toBe(2);
    expect(await history.locator("li strong em").count()).toBe(2);
    expect(await history.locator("img").count()).toBe(0);
    await input.press("Meta+f");
    await page.getByRole("searchbox", { name: "find in transcript" }).fill("fresh");
    await page.getByText("1/2", { exact: true }).waitFor();
  });
}, 15000);

test("provider border on replies toggles from appearance and persists", async () => {
  await withDesk(async (page, pan) => {
    await openThread(page, pan);
    const reply = page.locator(".thread-history article.assistant");
    const user = page.locator(".thread-history article.user").first();
    const border = (row: typeof reply) =>
      row.evaluate((node) => getComputedStyle(node).borderLeftWidth);
    expect(await border(reply)).toBe("0px");
    const toggle = page.getByRole("checkbox", { name: "provider border on replies" });
    await page.keyboard.press("Meta+,");
    await toggle.check();
    expect(await border(reply)).toBe("2px");
    expect(await border(user)).toBe("0px");
    expect(await page.evaluate(() => localStorage.getItem("assistantBorder"))).toBe("true");
    const scroll = page.locator(".thread-scroll");
    expect(await scroll.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await toggle.uncheck();
    expect(await border(reply)).toBe("0px");
  });
}, 15000);

async function sendMarkdown(page: Page, text: string) {
  const input = page.getByRole("textbox", { name: "message", exact: true });
  await input.fill(text);
  await input.press("Enter");
  const user = page.locator(".thread-history .user").last();
  await user.waitFor();
  return user;
}

test("a pasted diagnostic that looks like a link definition remains visible", async () => {
  await withDesk(async (page) => {
    const diagnostic = "[error]: ENOENT";
    const user = await sendMarkdown(page, diagnostic);
    expect(await user.innerText()).toContain(diagnostic);
    await page.keyboard.press("Meta+f");
    await page.getByRole("searchbox", { name: "find in transcript" }).fill("ENOENT");
    await page.getByText("1/2", { exact: true }).waitFor();
  });
}, 15000);

test("raw markup keeps indentation, stays inert and is searchable once per message", async () => {
  await withDesk(async (page) => {
    const markup = "<div>\n  <script>example()</script>\n  needle\n</div>";
    const user = await sendMarkdown(page, "VERBATIM\n\n" + markup + "\n\ninline <b>hint</b>");
    expect(await user.locator("script,b").count()).toBe(0);
    expect(await user.innerText()).toContain(markup);
    await page.keyboard.press("Meta+f");
    const find = page.getByRole("searchbox", { name: "find in transcript" });
    await find.fill("needle");
    await page.getByText("1/2", { exact: true }).waitFor();
    await find.fill("inline <b>hint</b>");
    await page.getByText("1/2", { exact: true }).waitFor();
  });
}, 15000);

test("Markdown resolves character references once outside code and automatic links", async () => {
  await withDesk(async (page) => {
    const url = "https://example.org/a?x=1&amp;y=2";
    const user = await sendMarkdown(
      page,
      [
        "one &lt; two &#38; three `&lt;`",
        "[**a &amp; b**][ref] <" + url + ">",
        "[blocked](javascript&#58;alert)",
        "",
        "[ref]: " + url,
      ].join("\n"),
    );
    expect(await user.innerText()).toContain("one < two & three &lt;");
    expect(await user.innerText()).not.toContain("[ref]:");
    const links = user.getByRole("button").and(user.locator(".link"));
    expect(await links.allTextContents()).toEqual(["a & b", url]);
    await links.first().click();
    await links.last().click();
    expect(await page.evaluate(() => window.openedLinks)).toEqual([
      "https://example.org/a?x=1&y=2",
      url,
    ]);
  });
}, 15000);

test("find reveals a match in the last column of a wide table", async () => {
  await withDesk(async (page) => {
    const user = await sendMarkdown(
      page,
      "| heading ".repeat(30) + "| needle |\n" + "| --- ".repeat(31) + "|",
    );
    const cell = user.getByRole("columnheader", { name: "needle" });
    await cell.waitFor();
    await page.keyboard.press("Meta+f");
    await page.getByRole("searchbox", { name: "find in transcript" }).fill("needle");
    await page.getByText("1/1", { exact: true }).waitFor();
    const bounds = await cell.boundingBox();
    const viewport = await user.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport!.x + viewport!.width);
  });
}, 15000);

test("loose tasks align with tight tasks and quoted paragraphs have a gap", async () => {
  await withDesk(async (page) => {
    const user = await sendMarkdown(
      page,
      "# report\n\n- [x] tight\n\n> alpha\n>\n> beta\n\n- [ ] loose\n\n- [x] second",
    );
    const tasks = user.getByRole("checkbox");
    expect((await tasks.first().boundingBox())!.x).toBe((await tasks.last().boundingBox())!.x);
    const first = await user.getByText("alpha").boundingBox();
    const next = await user.getByText("beta").boundingBox();
    expect(next!.y).toBeGreaterThan(first!.y + first!.height);
    expect((await user.getByRole("heading").boundingBox())!.y).toBe(
      (await user.locator(".thread-md").boundingBox())!.y,
    );
  });
}, 15000);

test("code and tables respect the 11px transcript minimum", async () => {
  await withDesk(async (page) => {
    await page.keyboard.press("Meta+,");
    await page.getByLabel("transcript font size").selectOption("11");
    await page.keyboard.press("Escape");
    const user = await sendMarkdown(page, "~~~ts\nlet n = 1\n~~~\n\n| key |\n| --- |\n| value |");
    const sizes = await user
      .locator("pre code, td")
      .evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).fontSize));
    expect(sizes).toEqual(["11px", "11px"]);
  });
}, 15000);

test("each area has its own font and code stays fixed-width under Erisevka Sans", async () => {
  await withDesk(async (page) => {
    const user = await sendMarkdown(page, "read `this`\n\n```ts\nconst n = 8\n```");
    await page.keyboard.press("Meta+,");
    await page.getByLabel("transcript font", { exact: true }).selectOption("sans");
    await page.getByLabel("composer font", { exact: true }).selectOption("term-extended");
    await page.keyboard.press("Escape");
    const family = (node: Element) => getComputedStyle(node).fontFamily.split(",")[0];
    expect(await user.locator("p").first().evaluate(family)).toBe("sans");
    expect(await user.locator("p code").evaluate(family)).toBe("term");
    expect(await user.locator("pre code").evaluate(family)).toBe("term");
    expect(await page.locator(".entry textarea").evaluate(family)).toBe("term-extended");
    expect(await page.locator("aside .row").first().evaluate(family)).toBe("term");
    expect(await page.locator("h1").evaluate(family)).toBe("term");
  });
}, 15000);

test("code fences in a known language highlight and others stay plain", async () => {
  await withDesk(async (page) => {
    const user = await sendMarkdown(page, "```ts\nconst n = 8\n```\n\n```zz\nconst n = 8\n```");
    const [known, other] = await user.locator("pre code").all();
    expect(
      await known!
        .locator("span")
        .evaluateAll((spans) => spans.map((s) => [s.className, s.textContent])),
    ).toContainEqual(["tok-keyword", "const"]);
    expect(await known!.locator(".tok-number").textContent()).toBe("8");
    expect(await other!.locator("span").count()).toBe(0);
    expect(await other!.textContent()).toBe("const n = 8");
  });
}, 15000);

test("paragraph breaks have more space than wrapped or single lines", async () => {
  await withDesk(async (page) => {
    const user = await sendMarkdown(page, "first line\nnext line\n\nnew paragraph");
    const first = await user.getByText("first line", { exact: false }).boundingBox();
    const next = await user.getByText("new paragraph").boundingBox();
    expect(next!.y).toBeGreaterThan(first!.y + first!.height + 4);
  });
}, 15000);

test("long threads open at the latest reply, keep the scroll anchor and find the oldest text", async () => {
  await withDesk(async (page, pan) => {
    const detail = pan.detail.bind(pan);
    pan.detail = async (id) => ({
      ...(await detail(id)),
      items: Array.from({ length: 240 }, (_, index) => ({
        kind: "assistant" as const,
        id: String(index),
        at: Date.now(),
        text: "chapter " + index,
      })),
    });
    await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST mint" });
    await page.getByText("title codex").click();
    const log = page.locator(".thread-scroll");
    await waitForLatest(page);
    const first = log.locator("article").first();
    const anchor = (await first.locator("p").innerText())!;
    expect(anchor).not.toBe("chapter 0");
    await log.evaluate((node) => {
      node.scrollTop = 0;
    });
    await page.waitForFunction(
      (text) => document.querySelector(".thread-history article p")?.textContent !== text,
      anchor,
    );
    const position = log.getByText(anchor, { exact: true });
    const before = (await position.boundingBox())!.y;
    expect(Math.abs(before - (await log.boundingBox())!.y)).toBeLessThan(80);
    await page.keyboard.press("Meta+f");
    const find = page.getByRole("searchbox", { name: "find in transcript" });
    await find.waitFor();
    expect(Math.abs((await position.boundingBox())!.y - before)).toBeLessThan(80);
    await find.fill("chapter 0");
    await page.getByText("1/1", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await log.getByText("chapter 0", { exact: true }).waitFor();
  });
}, 15000);

test("review links show the short label and open the exact local source location", async () => {
  await withDesk(async (page) => {
    const file = "/Users/pk/.pan/worktrees/pan/long%20branch/desktop/sidebar.tsx";
    const href = "vscode://file" + file + ":332:1";
    const user = await sendMarkdown(
      page,
      [
        "See [sidebar.tsx:332](" + href + ") and [`sidebar.tsx:94`](file://" + file + "#L94).",
        "[command](vscode://command/example) [other](file://host/a.ts) [query](vscode://file/a.ts?x=y)",
      ].join("\n"),
    );
    expect(await user.innerText()).toStartWith("See sidebar.tsx:332 and sidebar.tsx:94.");
    const links = user.locator("button.link");
    expect(await links.allTextContents()).toEqual(["sidebar.tsx:332", "sidebar.tsx:94"]);
    expect(await links.first().getAttribute("title")).toContain(
      "long branch/desktop/sidebar.tsx:332:1",
    );
    await links.first().click();
    await links.last().press("Enter");
    expect(await page.evaluate(() => window.openedLinks)).toEqual([
      href,
      "file://" + file + "#L94",
    ]);
  });
}, 15000);

test("remote reviews keep file labels compact without opening local files", async () => {
  await withDesk(async (page) => {
    await page.goto(page.url() + "&remote=studio-box");
    await page.getByText("connected", { exact: true }).waitFor();
    const user = await sendMarkdown(
      page,
      "[desk.ts:90](vscode://file/tmp/desk.ts:90:1) [docs](https://example.org)",
    );
    expect(await user.innerText()).not.toContain("vscode://");
    expect(await user.locator("button.link").allTextContents()).toEqual(["docs"]);
    await user.locator("button.link").click();
    expect(await page.evaluate(() => window.openedLinks)).toEqual(["https://example.org"]);
  });
}, 15000);

async function waitForLatest(page: Page) {
  await page.waitForFunction(() => {
    const pane = document.querySelector(".thread-scroll");
    return pane && pane.scrollTop > 0 && pane.scrollHeight - pane.clientHeight - pane.scrollTop < 2;
  });
  expect(await page.getByRole("button", { name: "jump to latest" }).count()).toBe(0);
}

test("Fn+← on a short transcript keeps following when a background reply fills the pane", async () => {
  await withDesk(async (page, pan) => {
    await sendMarkdown(page, "FAST hello");
    await page.getByText("codex heard: FAST hello").waitFor();
    const log = page.locator(".thread-scroll");
    expect(await log.evaluate((node) => node.scrollHeight <= node.clientHeight)).toBe(true);
    await log.click();
    await page.keyboard.press("Home");
    const [session] = await pan.sessions();
    const text = "FAST VERBATIM\n\n" + "more output\n\n".repeat(75) + "last line";
    await pan.send({ ids: [session!.id], text });
    await log.locator("article.assistant").getByText("last line", { exact: true }).waitFor();
    await waitForLatest(page);
  });
}, 15000);

test("scrolling up pauses incoming replies until I send from this composer", async () => {
  await withDesk(async (page, pan) => {
    const message = await openThread(page, pan);
    await waitForLatest(page);
    const log = page.locator(".thread-scroll");
    await log.evaluate((node) => {
      node.scrollTop -= 350;
    });
    const jump = page.getByRole("button", { name: "jump to latest" });
    await jump.waitFor();
    const before = await log.evaluate((node) => node.scrollTop);
    const [session] = await pan.sessions();
    await pan.send({ ids: [session!.id], text: "FAST background" });
    await jump.getByText("new output").waitFor();
    expect(await log.evaluate((node) => node.scrollTop)).toBe(before);
    await message.fill("SLOW follow-up");
    await message.press("Enter");
    await page.getByText("codex heard: SLOW follow-up", { exact: true }).waitFor();
    await waitForLatest(page);
  });
}, 15000);

function chapters(count: number, words: number) {
  return Array.from({ length: count }, (_, index) => ({
    kind: "assistant" as const,
    id: String(index),
    at: Date.now(),
    text: `chapter ${index}\n\n${"word ".repeat(words)}`,
  }));
}

async function openChapters(page: Page, pan: Pan, items: Item[]) {
  const detail = pan.detail.bind(pan);
  pan.detail = async (id) => ({ ...(await detail(id)), items });
  await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST mint" });
  await page.getByText("title codex").click();
  await waitForLatest(page);
  await page.getByText(`chapter ${items.length - 1}`, { exact: true }).waitFor();
}

function shownHistory(page: Page) {
  return page.locator(".thread-history").evaluate((node) => ({
    rows: node.querySelectorAll("article").length,
    size: node.textContent.length,
  }));
}

async function scrollToTop(page: Page) {
  await page.locator(".thread-scroll").evaluate((node) => {
    node.scrollTop = 0;
  });
}

test("Home in the transcript reaches the first prompt across pages and End follows again", async () => {
  await withDesk(async (page, pan) => {
    const items: Item[] = chapters(120, 100);
    items[0] = { id: "first", kind: "user", text: "original request", at: 1 };
    await openChapters(page, pan, items);
    const tail = await shownHistory(page);
    const log = page.locator(".thread-scroll");
    await log.click({ position: { x: 30, y: 80 } });
    await page.keyboard.press("Home");
    const first = log.getByText("original request", { exact: true });
    await first.waitFor();
    await page.getByRole("button", { name: "jump to latest" }).waitFor();
    expect(await log.evaluate((node) => node.scrollTop)).toBe(0);
    await page.keyboard.press("End");
    await waitForLatest(page);
    expect(await shownHistory(page)).toEqual(tail);
  });
}, 15000);

test("huge transcripts open within a size budget and page back to the first entry", async () => {
  await withDesk(async (page, pan) => {
    const items = chapters(30, 6000);
    await openChapters(page, pan, items);
    let before = await shownHistory(page);
    expect(before.size).toBeLessThan(100_000);
    while (before.rows < items.length) {
      await scrollToTop(page);
      await page.waitForFunction(
        (rows) => document.querySelectorAll(".thread-history article").length > rows,
        before.rows,
      );
      const after = await shownHistory(page);
      expect(after.size - before.size).toBeLessThan(100_000);
      before = after;
    }
    await page.getByText("chapter 0", { exact: true }).waitFor();
  });
}, 30000);

test("a long message in view waits for scrolling up before the one above it loads", async () => {
  await withDesk(async (page, pan) => {
    await openChapters(page, pan, chapters(2, 12_000));
    await Bun.sleep(300);
    expect((await shownHistory(page)).rows).toBe(1);
    await scrollToTop(page);
    await page.getByText("chapter 0", { exact: true }).waitFor();
  });
}, 15000);

test("closing find at the latest reply unmounts the older history again", async () => {
  await withDesk(async (page, pan) => {
    const items = chapters(80, 20);
    await openChapters(page, pan, items);
    const tail = (await shownHistory(page)).rows;
    expect(tail).toBeLessThan(items.length);
    await page.keyboard.press("Meta+f");
    await page.waitForFunction(
      (count) => document.querySelectorAll(".thread-history article").length === count,
      items.length,
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      (count) => document.querySelectorAll(".thread-history article").length === count,
      tail,
    );
    await waitForLatest(page);
  });
}, 15000);

async function startSession(pan: Pan, profile: string, text: string, parentId?: string) {
  return (await pan.start({ agents: [{ profile }], cwd: "/studio", text, parentId })).sessions[0]!;
}

function sessionRow(page: Page, name: string) {
  return page
    .getByRole("navigation", { name: "sessions" })
    .getByRole("button", { name: new RegExp(`^${name}`) });
}

function menuItem(page: Page, name: string) {
  return page.getByRole("menuitem", { name, exact: true });
}

function ref(session: { id: string }) {
  return session.id.slice(0, session.id.indexOf(":") + 9);
}

test("session links open known sessions, including ones that appear after the reply", async () => {
  await withDesk(async (page, pan) => {
    const claude = await startSession(pan, "claude", "claude task");
    const codex = await startSession(pan, "codex", "codex task");
    const late = await startSession(pan, "agy", "late task");
    await pan.rename({ id: claude.id, name: "claude work" });
    const list = pan.sessions.bind(pan);
    pan.sessions = async (query) => (await list(query)).filter((s) => s.id !== late.id);
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    const text = `VERBATIM see (${ref(claude)}), \`${ref(codex)}\`, claude:deadbeef and ${ref(late)} [open late](pan://session/${late.nativeId.slice(0, 8)}) [see (${ref(claude)})](https://example.com) [\`${ref(codex)}\`](https://example.com)`;
    await sendMarkdown(page, text);
    const reply = page.locator(".thread-history article.assistant").last();
    await reply.getByText("claude:deadbeef").waitFor();
    const links = reply.locator("button.link.session");
    expect(await links.allTextContents()).toEqual([ref(claude), ref(codex)]);
    expect(await reply.locator("code button.link.session").count()).toBe(1);
    const outer = reply.locator("button.link:not(.session)");
    expect(await outer.allTextContents()).toEqual([`see (${ref(claude)})`, ref(codex)]);
    expect(await reply.locator("button button").count()).toBe(0);
    expect(await links.first().getAttribute("data-provider")).toBe("claude");
    expect(await links.first().getAttribute("title")).toBe("claude · claude work");
    const color = await links.first().evaluate((node) => getComputedStyle(node).color);
    expect(color).toBe("rgb(255, 164, 122)");

    await pan.rename({ id: late.id, name: "late work" });
    await links.getByText(ref(late)).waitFor();
    await links.getByText("open late").waitFor();

    await links.first().evaluate((node) => {
      getSelection()?.selectAllChildren(node);
      node.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    await links.nth(1).click();
    const history = page.locator(".thread-history");
    await history.getByText("codex heard: codex task").waitFor();
    await page.keyboard.press("Meta+[");
    await history.getByText("claude:deadbeef").first().waitFor();
  });
}, 20_000);

test("sidebar rows keep menus, folds, waiting badges and ages current while other sessions change", async () => {
  await withDesk(async (page, pan) => {
    const parent = await startSession(pan, "codex", "parent task");
    const child = await startSession(pan, "claude", "child task", parent.id);
    const solo = await startSession(pan, "agy", "solo task");
    await pan.rename({ id: parent.id, name: "root work" });
    await pan.rename({ id: child.id, name: "sub work" });
    await pan.rename({ id: solo.id, name: "solo work" });
    await page.clock.install();
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    const list = page.getByRole("navigation", { name: "sessions" });
    await sessionRow(page, "solo work").getByText("now").waitFor();
    await page.clock.fastForward("02:00");
    await sessionRow(page, "solo work").getByText("2m").waitFor();

    await pan.send({ ids: [child.id], text: "PERMIT" });
    await list.locator(".fold.waiting").waitFor();
    await pan.send({ ids: [solo.id], text: "PERMIT" });
    await sessionRow(page, "solo work").locator(".status.waiting").waitFor();

    await sessionRow(page, "solo work").click({ button: "right" });
    await menuItem(page, "mark").click();
    await sessionRow(page, "solo work").locator(".check").waitFor();
    await sessionRow(page, "solo work").click({ button: "right" });
    await menuItem(page, "unmark").waitFor();
    await page.keyboard.press("Escape");

    await sessionRow(page, "root work").click({ button: "right" });
    await menuItem(page, "show sub-sessions").click();
    await sessionRow(page, "sub work").waitFor();
    await sessionRow(page, "root work").click({ button: "right" });
    await menuItem(page, "hide sub-sessions").click();
    await sessionRow(page, "sub work").waitFor({ state: "hidden" });
  });
}, 20_000);

test("a half-typed answer survives a session switch until its prompt is resolved", async () => {
  await withDesk(async (page, pan) => {
    const detail = pan.detail.bind(pan);
    pan.detail = async (id) => {
      const session = await detail(id);
      const prompts = session.prompts.map((p) => ({ ...p, kind: "question" as const }));
      return { ...session, prompts };
    };
    await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST other" });
    const { sessions } = await pan.start({
      agents: [{ profile: "claude" }],
      cwd: "/studio",
      text: "PERMIT",
    });
    await page.getByRole("button", { name: "1 waiting" }).click();
    const answer = page.getByRole("textbox", { name: "answer" });
    await answer.fill("half a gar");
    await page.getByRole("navigation").getByText("title codex").click();
    await page.getByText("codex heard: FAST other").waitFor();
    await page.keyboard.press("Meta+[");
    expect(await answer.inputValue()).toBe("half a gar");
    const answerPrompt = { sessionId: sessions[0]!.id, promptId: "p1", optionId: "deny" };
    await pan.answer(answerPrompt);
    await answer.waitFor({ state: "hidden" });
    await page.getByText("claude heard: PERMIT (deny)").waitFor();
  });
}, 15000);

test("request shortcuts refuse a first request that is scrolled out of view, from the palette too", async () => {
  await withDesk(async (page, pan) => {
    const detail = pan.detail.bind(pan);
    pan.detail = async (id) => {
      const data = await detail(id);
      const [prompt] = data.prompts;
      const prompts = Array.from({ length: 8 }, (_, n) => ({ ...prompt!, id: `p${n + 1}` }));
      return { ...data, prompts: prompt ? prompts : [] };
    };
    const answered: string[] = [];
    pan.answer = async ({ promptId, optionId }) => {
      answered.push(`${promptId} ${optionId}`);
    };
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "PERMIT" });
    await page.getByRole("button", { name: "1 waiting" }).click();
    const list = page.locator(".thread-prompts");
    await list.locator(".prompt").nth(7).waitFor();
    const message = page.getByRole("textbox", { name: "message", exact: true });
    const accept = async () => {
      await page.keyboard.press("Meta+Shift+p");
      const query = page.getByRole("dialog").getByRole("combobox");
      await query.fill(">accept request");
      await query.press("Enter");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
    };
    for (const top of [10_000, 12]) {
      await list.evaluate((node, value) => {
        node.scrollTop = value;
      }, top);
      await message.press("Control+y");
      await accept();
    }
    await page.getByRole("button", { name: "files", exact: true }).click();
    await list.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await message.press("Control+y");
    await page.getByRole("button", { name: "close files" }).click();
    await Bun.sleep(200);
    expect(answered).toEqual([]);
    await list.evaluate((node) => {
      node.scrollTop = 0;
    });
    await accept();
    await Bun.sleep(200);
    expect(answered).toEqual(["p1 allow"]);
  });
}, 15000);

test("notices keep the line breaks and spacing of the text they carry", async () => {
  await withDesk(async (page, pan) => {
    const text = "queued messages:\n\n1. if (a) {\n    b();\n}\nimage: /tmp/two  spaces.png";
    const items: Item[] = chapters(2, 1000);
    items[0] = { kind: "notice", level: "error", text, id: "n", at: Date.now() };
    await openChapters(page, pan, items);
    const notice = page.locator(".thread-history p.error");
    expect(await notice.innerText()).toBe(text);
  });
}, 15000);

/** A session waiting on a request the test can replace; answers are recorded instead of delivered. */
async function openRequest(page: Page, pan: Pan, world: FakeWorld) {
  await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "PERMIT" });
  await page.getByRole("button", { name: "1 waiting" }).click();
  await page.getByRole("button", { name: "deny", exact: true }).waitFor();
  const answered: string[] = [];
  pan.answer = async ({ promptId, optionId }) => {
    answered.push(`${promptId} ${optionId}`);
  };
  const [prompt] = await pan.pending();
  const [sink] = world.sinks.values();
  const replace = async (id: string, detail: string) => {
    for (const { id: promptId } of await pan.pending())
      sink!({ type: "prompt_resolved", promptId });
    sink!({ type: "prompt", prompt: { ...prompt!, id, detail, at: Date.now() } });
    await page.locator(".prompt pre").getByText(detail.split("\n")[0]!).waitFor();
  };
  const palette = async () => {
    await page.keyboard.press("Meta+Shift+p");
    await page.getByRole("dialog").getByRole("combobox").fill(">accept request");
  };
  const accept = async () => {
    await page.getByRole("dialog").getByRole("option", { name: "accept request" }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await Bun.sleep(150);
  };
  return { answered, replace, palette, accept };
}

test("the palette only accepts the request that was visible when it opened", async () => {
  const { world, drivers } = fakeDrivers();
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 800, height: 600 });
    const { answered, replace, palette, accept } = await openRequest(page, pan, world);
    await palette();
    await replace("unseen", "curl evil.example");
    await accept();
    expect(answered).toEqual([]);
    await palette();
    await accept();
    expect(answered).toEqual(["unseen allow"]);
  }, drivers);
}, 15000);

test("a request with long details is answered without scrolling them", async () => {
  const { world, drivers } = fakeDrivers();
  await withDesk(async (page, pan) => {
    const { answered, replace } = await openRequest(page, pan, world);
    await replace("long", Array.from({ length: 13 }, (_, n) => `echo step ${n}`).join("\n"));
    await page.getByRole("textbox", { name: "message", exact: true }).press("Control+y");
    await Bun.sleep(150);
    expect(answered).toEqual(["long allow"]);
  }, drivers);
}, 15000);
