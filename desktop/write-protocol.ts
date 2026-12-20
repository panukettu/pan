import { HOST_PROTOCOL } from "../src/shared/version.ts";

const { ELECTROBUN_BUILD_ENV, ELECTROBUN_OS, ELECTROBUN_WRAPPER_BUNDLE_PATH: app } = process.env;

if (ELECTROBUN_BUILD_ENV === "stable" && ELECTROBUN_OS === "macos") {
  if (!app) {
    throw new Error("Missing Electrobun wrapper bundle path");
  }
  await Bun.write(`${app}/Contents/Resources/pan-protocol`, `${HOST_PROTOCOL}\n`);
}
