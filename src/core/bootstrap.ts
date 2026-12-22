import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { isJson } from "../shared/config.ts";

export const BOOTSTRAP_FILE = ".pan-worktree.json";

export interface Bootstrap {
  copy: string[];
  commands: string[][];
}

function printable(value: unknown): value is string {
  return typeof value === "string" && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

function safePath(value: unknown): value is string {
  if (!printable(value) || value.includes("\\") || /^[a-z]:/iu.test(value)) {
    return false;
  }
  return value.split("/").every((part) => !["", ".", "..", ".git"].includes(part.toLowerCase()));
}

function command(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(printable) && Boolean(value[0]?.trim());
}

function copyPaths(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(safePath) || new Set(value).size !== value.length) {
    throw new Error(`${BOOTSTRAP_FILE} copy must list distinct relative file paths outside .git`);
  }
  return value;
}

function parseSetup(raw: unknown): Bootstrap {
  if (!isJson(raw) || Object.keys(raw).some((key) => key !== "copy" && key !== "commands")) {
    throw new Error(`${BOOTSTRAP_FILE} accepts only copy and commands`);
  }
  const { copy = [], commands = [] } = raw;
  if (!Array.isArray(commands) || !commands.every(command)) {
    throw new Error(`${BOOTSTRAP_FILE} commands must be argument arrays with an executable`);
  }
  return { copy: copyPaths(copy), commands };
}

export async function readBootstrap(repo: string) {
  const file = path.join(repo, BOOTSTRAP_FILE);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    return null;
  }
  if (!stat.isFile()) {
    throw new Error(`${BOOTSTRAP_FILE} must be a regular file`);
  }
  let raw: unknown;
  try {
    raw = await Bun.file(file).json();
  } catch {
    throw new Error(`Cannot read ${BOOTSTRAP_FILE} as JSON`);
  }
  const setup = parseSetup(raw);
  return setup.copy.length || setup.commands.length ? setup : null;
}

function digest(value: unknown) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

function approvalPath(home: string, repo: string) {
  const project = realpathSync(repo);
  const dir = path.join(home, "bootstrap");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const relative = path.relative(project, realpathSync(dir));
  if (!lstatSync(dir).isDirectory() || !(relative === ".." || relative.startsWith("../"))) {
    throw new Error("Bootstrap approvals require a private PAN_HOME outside the project");
  }
  return path.join(dir, digest(project));
}

function fingerprint(repo: string, setup: Bootstrap) {
  const { dev, ino } = lstatSync(path.join(repo, ".git"), { bigint: true });
  return digest([realpathSync(repo), String(dev), String(ino), setup]);
}

export function setBootstrapApproval(home: string, repo: string, setup: Bootstrap | null) {
  const file = approvalPath(home, repo);
  if (!setup) {
    rmSync(file, { force: true });
    return;
  }
  const temp = `${file}.${crypto.randomUUID()}`;
  writeFileSync(temp, fingerprint(repo, setup), { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

export async function approvedBootstrap(home: string, repo: string) {
  const setup = await readBootstrap(repo);
  if (!setup) {
    return null;
  }
  const file = approvalPath(home, repo);
  const regular = lstatSync(file, { throwIfNoEntry: false })?.isFile();
  if (!regular || (await Bun.file(file).text()) !== fingerprint(repo, setup)) {
    throw new Error(
      `Worktree setup needs approval. Run pan bootstrap in ${JSON.stringify(repo)} on the host, then retry.`,
    );
  }
  return setup;
}
