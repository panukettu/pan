import { out } from "./watch.ts";

function agentVersion(bin: string) {
  try {
    const probe = Bun.spawnSync([bin, "--version"], { timeout: 5000 });
    if (!probe.success) {
      return undefined;
    }
    const text = `${probe.stdout.toString()}\n${probe.stderr.toString()}`;
    return /\d+(?:\.\d+)+(?:[-+][\w.-]+)?/u.exec(text)?.[0];
  } catch {
    return undefined;
  }
}

function versionChange(before: string | undefined, after: string | undefined) {
  return before || after ? `${before ?? "?"} → ${after ?? "?"}` : "";
}

async function updateAgent(name: string) {
  const bin = Bun.which(name);
  if (!bin) {
    out(`${name}: skipped (not on PATH)`);
    return;
  }
  const before = agentVersion(bin);
  const child = Bun.spawn([bin, "update"], { stdio: ["inherit", "inherit", "inherit"] });
  const code = await child.exited;
  const versions = versionChange(before, agentVersion(name));
  if (code !== 0) {
    throw new Error(`exit ${code}${versions ? `, ${versions}` : ""}`);
  }
  out(`${name}: ${versions || "version unknown"}`);
}

export async function updateAgents() {
  for (const name of ["codex", "agy", "claude"]) {
    try {
      await updateAgent(name);
    } catch (error) {
      process.stderr.write(
        `${name} update failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    }
  }
}
