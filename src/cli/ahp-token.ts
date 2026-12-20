import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const TOKEN_BYTES = 32;

export function ahpTokenPath(home: string) {
  return path.join(home, "ahp-token");
}

export function readAhpToken(home: string) {
  const file = ahpTokenPath(home);
  if (!existsSync(file)) {
    return null;
  }
  return readFileSync(file, "utf8").trim() || null;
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

/** The token AHP clients connect with: kept across host restarts, readable by the owner only. */
export function ensureAhpToken(home: string) {
  const existing = readAhpToken(home);
  if (existing) {
    ownerOnly(ahpTokenPath(home));
    return existing;
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const token = randomHex();
  const temp = `${ahpTokenPath(home)}.${process.pid}.tmp`;
  writeFileSync(temp, `${token}\n`, { mode: 0o600 });
  ownerOnly(temp);
  renameSync(temp, ahpTokenPath(home));
  return token;
}
