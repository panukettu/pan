import { $ } from "bun";

const {
  ELECTROBUN_OS,
  ELECTROBUN_BUILD_ENV: env,
  ELECTROBUN_BUILD_DIR: dir,
  ELECTROBUN_APP_NAME: name,
  ELECTROBUN_ARCH: arch,
} = process.env;

if (ELECTROBUN_OS === "macos") {
  const suffix = env === "stable" ? "" : `-${env}`;
  const app = `${dir}/${name}${suffix}.app`;
  const output = `${app}/Contents/Resources/libpan-native.dylib`;
  await $`clang -shared -fobjc-arc -arch ${arch} -mmacosx-version-min=13.0 -framework AppKit mouse-nav.m app-icon.m -o ${output}`;
}
