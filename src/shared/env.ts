import type { Profile, TerminalCommand } from "../types.ts";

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

const MASK = "***";
const ENV_REF = /^\$[A-Za-z_]\w*$/u;

/** A profile as shown to users and agents: literal env values masked, `$NAME` references and empty strings kept. */
export function maskedProfile(profile: Profile): Profile {
  if (!profile.env) {
    return profile;
  }
  const env = Object.entries(profile.env).map(([key, value]) => [key, maskedValue(value)]);
  return { ...profile, env: Object.fromEntries(env) };
}

function maskedValue(value: string) {
  return value === "" || ENV_REF.test(value) ? value : MASK;
}
