import type { TerminalCommand } from "../types.ts";

/** The env to spawn a terminal command with: `inherited` minus the cleared names, then the command's own vars. */
export function terminalEnv(
  command: TerminalCommand,
  inherited: Record<string, string | undefined>,
) {
  const kept = Object.entries(inherited).filter(
    ([key]) => !command.clearPrefixes.some((prefix) => key.startsWith(prefix)),
  );
  return { ...Object.fromEntries(kept), ...command.env };
}
