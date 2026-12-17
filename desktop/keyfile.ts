import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { defaultText, parseBindings, type KeyFile, type SaveKeys } from "./keys.ts";

async function load(file: string) {
  if (!(await Bun.file(file).exists())) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, defaultText, { flag: "wx" });
  }
  return { path: file, text: await Bun.file(file).text() };
}

export function keyStore(home: string) {
  const file = path.join(home, "desktop", "keybindings.json");
  let reading: Promise<KeyFile> | undefined;
  return {
    read: async () => {
      if (reading) {
        return reading;
      }
      reading = load(file);
      try {
        return await reading;
      } finally {
        reading = undefined;
      }
    },
    save: async ({ previous, text }: SaveKeys) => {
      parseBindings(text);
      if ((await Bun.file(file).text()) !== previous) {
        throw new Error("keybindings.json changed on disk · reopen settings");
      }
      const temp = `${file}.${crypto.randomUUID()}`;
      await Bun.write(temp, text);
      await rename(temp, file);
      return { path: file, text };
    },
  };
}
