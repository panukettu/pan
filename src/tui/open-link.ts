const OPENER = process.platform === "darwin" ? "open" : "xdg-open";
const FAILURE_WINDOW_MS = 2000;

export function isWebLink(url: string) {
  return URL.canParse(url) && ["https:", "http:"].includes(new URL(url).protocol);
}

/** `xdg-open` can stay up as long as the browser: only an early exit tells a failure. */
export async function openLink(url: string) {
  const child = Bun.spawn([OPENER, url], { stdio: ["ignore", "ignore", "ignore"] });
  child.unref();
  const code = await Promise.race([child.exited, Bun.sleep(FAILURE_WINDOW_MS)]);
  if (code) {
    throw new Error(`${OPENER} exited with code ${code}`);
  }
}
