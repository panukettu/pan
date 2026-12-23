import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { withDesk } from "./harness.ts";

const SECRET_NAME = "PAN_DESKTOP_TEST_MAIL_SECRET";

function mailProvider() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ access_token: "private-access", token_type: "Bearer" }),
  });
}

async function openMcp(page: Page) {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "settings" });
  await dialog.getByRole("button", { name: "mcp", exact: true }).click();
  return dialog;
}

async function addMail(pan: Pan, base: string, clientSecret?: string) {
  await pan.mcpServers({
    mail: {
      type: "http",
      url: `${base}/mcp`,
      oauth: {
        clientId: "desktop-id",
        ...(clientSecret && { clientSecret }),
        authorizationUrl: `${base}/authorize?access_type=offline&prompt=consent`,
        tokenUrl: `${base}/token`,
        scopes: ["mail.read"],
      },
    },
  });
}

async function openedLink(page: Page, index: number) {
  await page.waitForFunction((at) => window.openedLinks.length > at, index);
  return new URL(await page.evaluate((at) => window.openedLinks[at]!, index));
}

async function answerSignIn(link: URL, answer: Record<string, string>) {
  const callback = new URL(link.searchParams.get("redirect_uri")!);
  callback.search = new URLSearchParams({
    ...answer,
    state: link.searchParams.get("state")!,
  }).toString();
  await fetch(callback);
}

test("an OAuth server is added and edited without storing a literal secret", async () => {
  await withDesk(async (page, pan) => {
    const dialog = await openMcp(page);
    await dialog.getByRole("button", { name: "+ add server" }).click();
    const field = (label: string) => dialog.getByLabel(label, { exact: true });
    await field("name").fill("mail");
    await field("url").fill("https://mail.example.com/mcp");
    await field("OAuth sign-in (hosted servers such as Gmail)").check();
    await field("client id").fill("desktop-id");
    await field("client secret variable (optional)").fill("literal-secret");
    await field("authorization url").fill(
      "https://accounts.example.com/auth?access_type=offline&login_hint=private",
    );
    await field("token url").fill("https://accounts.example.com/token");
    await field("scopes (separated by spaces or lines)").fill("mail.read  mail.send\nprofile");
    await field("redirect port (optional)").fill("8766");
    await dialog.getByText("http://127.0.0.1:8766/callback").waitFor();
    await dialog.getByRole("button", { name: "save", exact: true }).click();
    const alert = dialog.getByRole("alert");
    await alert.getByText(/environment variable/u).waitFor();
    expect(await alert.innerText()).not.toContain("literal-secret");
    const [message, frame] = [(await alert.boundingBox())!, (await dialog.boundingBox())!];
    expect(message.y).toBeGreaterThanOrEqual(frame.y);
    expect(message.y + message.height).toBeLessThanOrEqual(frame.y + frame.height);
    expect(await pan.mcpServers()).toEqual([]);
    await field("client secret variable (optional)").fill(`$${SECRET_NAME}`);
    await dialog.getByRole("button", { name: "save", exact: true }).click();
    await dialog.getByText(`missing ${SECRET_NAME}`).waitFor();
    const oauth = {
      clientId: "desktop-id",
      clientSecret: `$${SECRET_NAME}`,
      authorizationUrl: "https://accounts.example.com/auth?access_type=offline&login_hint=private",
      tokenUrl: "https://accounts.example.com/token",
      scopes: ["mail.read", "mail.send", "profile"],
      redirectPort: 8766,
    };
    const url = "https://mail.example.com/mcp";
    expect(pan.config.mcpServers["mail"]).toEqual({ type: "http", url, oauth });
    const authorizationUrl = "https://accounts.example.com/auth?access_type=offline&login_hint=***";
    const masked = { ...oauth, authorizationUrl };
    expect((await pan.mcpServers())[0]?.config).toEqual({ type: "http", url, oauth: masked });
    await dialog.getByRole("button", { name: "edit", exact: true }).click();
    expect(await field("authorization url").inputValue()).toBe(authorizationUrl);
    await field("url").fill(`${url}/v2`);
    await dialog.getByRole("button", { name: "save", exact: true }).click();
    await dialog.getByText(`${url}/v2`).waitFor();
    expect(pan.config.mcpServers["mail"]).toEqual({ type: "http", url: `${url}/v2`, oauth });
    await dialog.getByRole("button", { name: "edit", exact: true }).click();
    await field("client secret variable (optional)").fill(`\${${SECRET_NAME}}`);
    await dialog.getByRole("button", { name: "save", exact: true }).click();
    await dialog.getByText(`missing ${SECRET_NAME}`).waitFor();
    expect(pan.config.mcpServers["mail"]).toMatchObject({
      oauth: { clientSecret: `\${${SECRET_NAME}}` },
    });
    await dialog.getByRole("button", { name: "sign in mail" }).click();
    await alert.getByText(new RegExp(SECRET_NAME, "u")).waitFor();
    expect(await page.evaluate(() => window.openedLinks)).toEqual([]);
  });
}, 15000);

test("a browser sign-in connects, cancels, fails and signs out from the server's row", async () => {
  using provider = mailProvider();
  await withDesk(async (page, pan) => {
    await addMail(pan, provider.url.origin);
    const dialog = await openMcp(page);
    const button = (name: string) => dialog.getByRole("button", { name: `${name} mail` });
    await dialog.getByText("signed out").waitFor();
    expect(await page.evaluate(() => window.openedLinks)).toEqual([]);
    await button("sign in").click();
    const first = await openedLink(page, 0);
    expect(first.searchParams.get("prompt")).toBe("consent");
    await dialog.getByText("finish in browser").waitFor();
    expect(await dialog.innerText()).not.toContain(first.searchParams.get("state")!);
    await button("reopen").click();
    expect((await openedLink(page, 1)).href).toBe(first.href);
    await button("cancel").click();
    await dialog.getByText("signed out").waitFor();
    await button("sign in").click();
    await answerSignIn(await openedLink(page, 2), { error: "access_denied" });
    await dialog.getByText("sign-in failed").waitFor();
    await dialog.getByText(/access_denied/u).waitFor();
    await button("sign in").click();
    await answerSignIn(await openedLink(page, 3), { code: "private-code" });
    await dialog.getByText("connected", { exact: true }).waitFor();
    expect(await page.content()).not.toMatch(/private-(?:access|code)/u);
    await button("sign out").click();
    await dialog.getByText("signed out").waitFor();
    expect((await pan.mcpServers())[0]?.oauth).toEqual({ state: "disconnected" });
  });
}, 15000);

test("a finished sign-in leaves an open form and its error alone", async () => {
  using provider = mailProvider();
  await withDesk(async (page, pan) => {
    await addMail(pan, provider.url.origin);
    const dialog = await openMcp(page);
    await dialog.getByRole("button", { name: "sign in mail" }).click();
    const link = await openedLink(page, 0);
    await dialog.getByRole("button", { name: "edit", exact: true }).click();
    const secret = dialog.getByLabel("client secret variable (optional)", { exact: true });
    await secret.fill("half-typed");
    await dialog.getByRole("button", { name: "save", exact: true }).click();
    await dialog.getByRole("alert").waitFor();
    const reads = pan.mcpServers.bind(pan);
    let connected = 0;
    pan.mcpServers = async (patch) => {
      const list = await reads(patch);
      connected += list[0]?.oauth?.state === "connected" ? 1 : 0;
      return list;
    };
    await answerSignIn(link, { code: "private-code" });
    const deadline = Date.now() + 4000;
    while (!connected && Date.now() < deadline) await Bun.sleep(20);
    await Bun.sleep(100);
    expect(connected).toBe(1);
    expect(await secret.inputValue()).toBe("half-typed");
    expect(await dialog.getByRole("alert").isVisible()).toBe(true);
    await dialog.getByRole("button", { name: "cancel", exact: true }).click();
    await dialog.getByText("connected", { exact: true }).waitFor();
    await Bun.sleep(1200);
    expect(connected).toBe(1);
  });
}, 15000);

test("a browser that does not open cancels the sign-in and says why", async () => {
  using provider = mailProvider();
  await withDesk(async (page, pan) => {
    await addMail(pan, provider.url.origin);
    await page.goto(page.url() + "&no-browser");
    await page.getByText("connected", { exact: true }).waitFor();
    const dialog = await openMcp(page);
    await dialog.getByRole("button", { name: "sign in mail" }).click();
    await dialog.getByRole("alert").getByText("could not open link").waitFor();
    await dialog.getByText("signed out").waitFor();
    expect((await pan.mcpServers())[0]?.oauth).toEqual({ state: "disconnected" });
  });
}, 15000);

test("a remote host's sign-in state shows without controls", async () => {
  await withDesk(async (page, pan) => {
    await addMail(pan, "https://mail.example.com");
    await page.goto(page.url() + "&remote=studio-box");
    await page.getByText("connected", { exact: true }).waitFor();
    const dialog = await openMcp(page);
    await dialog.getByText("signed out").waitFor();
    expect(await dialog.getByRole("button", { name: /mail|edit|remove|add server/u }).count()).toBe(
      0,
    );
  });
}, 15000);
