import { chromium, type Page } from "playwright-core";

import { Pan } from "../../src/core/pan.ts";
import { serve } from "../../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "../../test/fake-driver.ts";
import config from "../electrobun.config.ts";

export const token = "desktop-test";
type Restart = () => Promise<void>;

/** A real core and server; only the agents are fake. */
export async function withHost(
  run: (pan: Pan, port: number, restart: Restart) => Promise<void>,
  drivers = fakeDrivers().drivers,
) {
  const pan = new Pan({ config: testConfig(tempHome()), drivers });
  let daemon = serve(pan, 0, { token });
  const port = daemon.port!;
  try {
    await run(pan, port, async () => {
      await daemon.stop(true);
      daemon = serve(pan, port, { token });
    });
  } finally {
    await daemon.stop(true);
    await pan.dispose();
  }
}

async function serveView() {
  const { define, external } = config.build.views.desk;
  const entrypoints = [import.meta.dir + "/view.tsx"];
  const bundle = await Bun.build({ entrypoints, target: "browser", define, external });
  const script = { headers: { "content-type": "text/javascript" } };
  const assets = Object.entries(config.build.copy).map(([file, dest]) => [
    file === "index.html" ? "/" : dest.replace("views/desk/", "/"),
    new Response(Bun.file(import.meta.dir + "/../" + file)),
  ]);
  const routes = {
    ...Object.fromEntries(assets),
    "/index.js": new Response(bundle.outputs[0], script),
  };
  return Bun.serve({ hostname: "127.0.0.1", port: 0, routes });
}

export function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

export async function withDesk(
  run: (page: Page, pan: Pan, restart: Restart) => Promise<void>,
  drivers = fakeDrivers().drivers,
) {
  const server = await serveView();
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    await withHost(async (pan, port, restart) => {
      const page = await browser.newPage({ viewport: { width: 1152, height: 768 } });
      const errors: Error[] = [];
      page.on("pageerror", (error) => errors.push(error));
      page.setDefaultTimeout(4000);
      await page.goto(`${server.url}?url=ws://127.0.0.1:${port}/ws`);
      await page.getByText("connected", { exact: true }).waitFor();
      await run(page, pan, restart);
      if (errors.length) throw new AggregateError(errors, "unexpected webview errors");
    }, drivers);
  } finally {
    await browser.close();
    await server.stop(true);
  }
}
