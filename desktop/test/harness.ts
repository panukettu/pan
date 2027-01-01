import { chromium, type Page } from "playwright-core";

import { Pan } from "../../src/core/pan.ts";
import { categoryStore } from "../../src/native/categories.ts";
import { serve } from "../../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "../../test/fake-driver.ts";
import config from "../electrobun.config.ts";
import { keyStore } from "../keyfile.ts";

const macOptionKeys = {
  KeyC: "ç",
  KeyH: "˙",
  KeyL: "¬",
  KeyJ: "∆",
  KeyK: "˚",
  KeyD: "∂",
  KeyU: "Dead",
  Digit8: "•",
  Digit9: "ª",
  Minus: "–",
  Equal: "≠",
  BracketLeft: "“",
  BracketRight: "‘",
  Backslash: "«",
  Semicolon: "…",
  Quote: "æ",
  Comma: "≤",
  Period: "≥",
  Slash: "÷",
  Backquote: "Dead",
};

export async function pressMacOpt(
  page: Page,
  code: keyof typeof macOptionKeys,
  opts: Pick<KeyboardEventInit, "key" | "metaKey"> = {},
) {
  const init = {
    code,
    key: opts.key ?? macOptionKeys[code],
    metaKey: opts.metaKey,
    altKey: true,
    bubbles: true,
    cancelable: true,
  };
  await page.evaluate((event) => {
    for (const type of ["keydown", "keyup"]) {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent(type, event));
    }
  }, init);
}

export async function serveView(keys: ReturnType<typeof keyStore>, home = tempHome()) {
  const categories = await categoryStore(home);
  const assets = Object.fromEntries(
    Object.entries(config.build.copy).map(([file, dest]) => [
      file === "index.html" ? "/" : dest.replace("views/desk/", "/"),
      new Response(Bun.file(import.meta.dir + "/../" + file)),
    ]),
  );
  const bundle = await Bun.build({
    entrypoints: [import.meta.dir + "/view.tsx"],
    target: "browser",
    define: config.build.views.desk.define,
    external: config.build.views.desk.external,
  });
  if (!bundle.success) throw new AggregateError(bundle.logs);
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      ...assets,
      "/categories": {
        GET: () => Response.json(categories()),
        POST: async (request) => Response.json(categories(await request.json())),
      },
      "/keys": {
        GET: async () => Response.json(await keys.read()),
        POST: async (request) => {
          try {
            return Response.json(await keys.save(await request.json()));
          } catch (error) {
            return new Response(String(error), { status: 400 });
          }
        },
      },
      "/index.js": new Response(bundle.outputs[0], {
        headers: { "content-type": "text/javascript; charset=utf-8" },
      }),
    },
  });
}

type Restart = () => Promise<void>;
export async function withDesk(
  run: (page: Page, pan: Pan, restart: Restart) => Promise<void>,
  drivers = fakeDrivers().drivers,
) {
  const pan = new Pan({
    config: testConfig(tempHome()),
    drivers,
    bridge: (token) => ({
      instructions: "",
      url: "http://127.0.0.1/mcp",
      headers: { "x-pan-session": token },
    }),
  });
  let daemon = serve(pan, 0, { token: "desktop-test" });
  const server = await serveView(keyStore(tempHome()), pan.config.home);
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({ viewport: { width: 1152, height: 768 } });
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    page.setDefaultTimeout(4000);
    await page.goto(server.url + "?url=ws://127.0.0.1:" + daemon.port + "/ws");
    await page.getByText("connected", { exact: true }).waitFor();
    await run(page, pan, async () => {
      const port = daemon.port!;
      await daemon.stop(true);
      daemon = serve(pan, port, { token: "desktop-test" });
    });
    if (errors.length) throw new AggregateError(errors, "unexpected webview errors");
  } finally {
    await browser.close();
    await server.stop(true);
    await daemon.stop(true);
    await pan.dispose();
  }
}

export function delayTranscript(pan: Pan) {
  const detail = pan.detail.bind(pan);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  pan.detail = async (id) => {
    await gate;
    return detail(id);
  };
  return release;
}
