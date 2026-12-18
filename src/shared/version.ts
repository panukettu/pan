import versions from "../../versions.json" with { type: "json" };

export type Component = keyof typeof versions;

const TAG = /^v(?<version>\d+\.\d+\.\d+)(?:-(?<component>core|tui|desktop))?$/u;
const CLIENT_TAG = /^(?<component>desktop|tui)-v(?<version>\d+\.\d+\.\d+)$/u;

export function parseReleaseTag(tag: string) {
  const match = TAG.exec(tag) ?? CLIENT_TAG.exec(tag);
  const version = match?.groups?.["version"];
  return version ? { version, component: match?.groups?.["component"] } : null;
}

export function componentVersion(component: Component, tag: string) {
  const release = parseReleaseTag(tag);
  if (!release || (release.component && release.component !== component)) {
    throw new Error(`Invalid ${component} release tag: ${tag}`);
  }
  return release.version;
}

export const VERSION = componentVersion("core", versions.core);
export const TUI_VERSION = componentVersion("tui", versions.tui);
export const DESKTOP_VERSION = componentVersion("desktop", versions.desktop);
export const HOST_PROTOCOL = 1;
