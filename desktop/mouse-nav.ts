import { dlopen, FFIType, JSCallback } from "bun:ffi";
import { existsSync } from "node:fs";

import { mouseCommands, type Command } from "./keys.ts";
import { nativeLibrary } from "./native.ts";

export function installMouseNavigation(send: (command: Command) => void) {
  if (process.platform !== "darwin" || !existsSync(nativeLibrary)) {
    return () => undefined;
  }
  const lib = dlopen(nativeLibrary, {
    pan_install_mouse_nav: { args: [FFIType.function], returns: FFIType.void },
    pan_remove_mouse_nav: { args: [], returns: FFIType.void },
  });
  const callback = new JSCallback(
    (button: number) => {
      const command = mouseCommands[button];
      if (command) {
        send(command);
      }
    },
    { args: [FFIType.i32], returns: FFIType.void, threadsafe: true },
  );
  lib.symbols.pan_install_mouse_nav(callback);
  return () => {
    if (!callback.ptr) {
      return;
    }
    lib.symbols.pan_remove_mouse_nav();
    callback.close();
    lib.close();
  };
}
