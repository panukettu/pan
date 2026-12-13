import type { Profile, TerminalCommand } from "../types.ts";

export function editorArgv(path: string, env: Record<string, string | undefined>) {
  const editor = env["VISUAL"]?.trim() || env["EDITOR"]?.trim() || "vi";
  return ["/bin/sh", "-c", `${editor} "$1"`, "sh", path];
}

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

/** The env for processes pan runs without a terminal: `inherited` without Rex's `REX_*` vars, then `overrides`. */
export function headlessEnv(
  inherited: Record<string, string | undefined>,
  overrides?: Record<string, string>,
) {
  const kept = Object.entries(inherited).filter(([key]) => !key.startsWith("REX_"));
  return { ...Object.fromEntries(kept), ...overrides };
}

const MASK = "***";
const ENV_REF = /^\$[A-Za-z_]\w*$/u;

/** True for `$NAME` env references (expanded at spawn and kept unmasked in output). */
export function isEnvRef(value: string) {
  return ENV_REF.test(value);
}

/** A profile as shown to users and agents: literal env values masked, `$NAME` references and empty strings kept. */
export function maskedProfile(profile: Profile): Profile {
  if (!profile.env) {
    return profile;
  }
  const env = Object.entries(profile.env).map(([key, value]) => [key, maskedValue(value)]);
  return { ...profile, env: Object.fromEntries(env) };
}

function maskedValue(value: string) {
  return value === "" || isEnvRef(value) ? value : MASK;
}
