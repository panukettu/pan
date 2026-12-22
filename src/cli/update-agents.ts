import { PROVIDER_CLIS, providerVersion } from "../core/provider-updates.ts";
import { out } from "./watch.ts";

function versionChange(before: string | null, after: string | null) {
  return before || after ? `${before ?? "?"} → ${after ?? "?"}` : "";
}

async function updateAgent(name: string) {
  const bin = Bun.which(name);
  if (!bin) {
    out(`${name}: skipped (not on PATH)`);
    return;
  }
  const before = await providerVersion(bin);
  const child = Bun.spawn([bin, "update"], { stdio: ["inherit", "inherit", "inherit"] });
  const code = await child.exited;
  const versions = versionChange(before, await providerVersion(name));
  if (code !== 0) {
    throw new Error(`exit ${code}${versions ? `, ${versions}` : ""}`);
  }
  out(`${name}: ${versions || "version unknown"}`);
}

export async function updateAgents() {
  for (const name of PROVIDER_CLIS) {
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
