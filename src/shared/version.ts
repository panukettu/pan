import versions from "../../versions.json" with { type: "json" };

export const VERSION = versions.core.slice(1);
export const TUI_VERSION = versions.tui.replace(/^(?:tui-)?v/u, "");
export const DESKTOP_VERSION = versions.desktop.replace(/^(?:desktop-)?v/u, "");
export const HOST_PROTOCOL = 1;
