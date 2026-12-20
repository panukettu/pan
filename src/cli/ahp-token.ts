import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const TOKEN_BYTES = 32;

export function ahpTokenPath(home: string) {
  return path.join(home, "ahp-token");
}

export function readAhpToken(home: string) {
  try {
    return readFileSync(ahpTokenPath(home), "utf8").trim() || null;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function randomHex() {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  return Buffer.from(bytes).toString("hex");
}

/** Drops group/other access to `file` on POSIX: `mode` on create is masked and ignored for existing files. */
export function ownerOnly(file: string) {
  // oxlint-disable-next-line no-bitwise -- permission bits
  if (process.platform !== "win32" && (statSync(file).mode & 0o077) !== 0) {
    chmodSync(file, 0o600);
  }
}

function createToken(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const token = randomHex();
  try {
    writeFileSync(ahpTokenPath(home), `${token}\n`, { flag: "wx", mode: 0o600 });
    return token;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
  }
  return readCreatedToken(home);
}

// Another creator can still be between open and write.
function readCreatedToken(home: string) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const existing = readAhpToken(home);
    if (existing) {
      return existing;
    }
    Bun.sleepSync(5);
  }
  throw new Error(`Empty AHP token at ${ahpTokenPath(home)}`);
}

export function ensureAhpToken(home: string) {
  const token = readAhpToken(home) ?? createToken(home);
  ownerOnly(ahpTokenPath(home));
  return token;
}
