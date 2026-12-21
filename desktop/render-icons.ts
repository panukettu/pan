import { $ } from "bun";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sizes = [16, 32, 128, 256, 512];

async function render(name: string) {
  const svg = new URL(`icons/${name}.svg`, import.meta.url).pathname;
  const png = svg.replace(/\.svg$/u, ".png");
  await $`${chrome} --headless --hide-scrollbars --default-background-color=00000000 --window-size=1024,1024 --screenshot=${png} ${svg}`.quiet();
  return png;
}

const primary = await render("primary");
await render("secondary");
await render("tertiary");
const iconset = new URL("icon.iconset", import.meta.url).pathname;
for (const size of sizes) {
  await $`sips -z ${size} ${size} ${primary} --out ${iconset}/icon_${size}x${size}.png`.quiet();
  await $`sips -z ${size * 2} ${size * 2} ${primary} --out ${iconset}/icon_${size}x${size}@2x.png`.quiet();
}
