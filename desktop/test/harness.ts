import { chromium, type Page } from "playwright-core";

import { Pan } from "../../src/core/pan.ts";
import { serve } from "../../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "../../test/fake-driver.ts";
import { keyStore } from "../keyfile.ts";

export async function serveView(keys: ReturnType<typeof keyStore>) {
  const styles = await Promise.all(
    ["style", "sidebar", "composer", "thread", "workflows", "files"].map(async (name) =>
      Bun.file(import.meta.dir + "/../" + name + ".css").text(),
    ),
  );
  const bundle = await Bun.build({
    entrypoints: [import.meta.dir + "/view.tsx"],
    target: "browser",
  });
  if (!bundle.success) throw new AggregateError(bundle.logs);
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      "/pan.png": new Response(Bun.file(import.meta.dir + "/../pan.png")),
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
      "/": new Response(
        '<link rel="stylesheet" href="/style.css"><body><script type="module" src="/view.js"></script>',
        { headers: { "content-type": "text/html; charset=utf-8" } },
      ),
      "/style.css": new Response(styles.join("\n"), {
        headers: { "content-type": "text/css; charset=utf-8" },
      }),
      "/view.js": new Response(bundle.outputs[0], {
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
  const server = await serveView(keyStore(tempHome()));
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
