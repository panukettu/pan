import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { isJson, jsonText, type Json } from "../shared/config.ts";
import type {
  BootstrapProject,
  BootstrapSetup,
  ForkHead,
  PermissionMode,
  PullRequestRef,
} from "../types.ts";
import { run } from "./proc.ts";

const BOOTSTRAP_FILE = "bootstrap.json";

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

function parseSetup(raw: unknown): BootstrapSetup {
  if (!isJson(raw) || Object.keys(raw).some((key) => key !== "copy" && key !== "commands")) {
    throw new Error(`${BOOTSTRAP_FILE} accepts only copy and commands`);
  }
  const { copy = [], commands = [] } = raw;
  if (!Array.isArray(commands) || !commands.every(command)) {
    throw new Error(`${BOOTSTRAP_FILE} commands must be argument arrays with an executable`);
  }
  return { copy: copyPaths(copy), commands };
}

function digest(value: unknown) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

function pullName({ owner, repo, number }: PullRequestRef) {
  return `${owner}/${repo}#${number}`.toLowerCase();
}

function approvalName(repo: string, fork?: ForkHead) {
  return digest(fork ? [repo, pullName(fork.pr)] : repo);
}

function approvalPath(home: string, repo: string, fork?: ForkHead) {
  const dir = path.join(realpathSync(home), "bootstrap");
  const relative = path.relative(repo, dir);
  if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
    throw new Error("Bootstrap approvals require a private PAN_HOME outside the project");
  }
  const file = path.join(dir, approvalName(repo, fork));
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  if (folder && !folder.isDirectory()) {
    throw new Error("Unsafe bootstrap approval storage. Expected a directory without symlinks.");
  }
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) {
    throw new Error("Unsafe bootstrap approval storage. Expected a regular approval file.");
  }
  return file;
}

function marker(home: string, checkout: string) {
  return path.join(home, `.incomplete-worktree-${digest(checkout)}`);
}

export function incompleteCheckout(home: string, checkout: string) {
  return Boolean(lstatSync(marker(home, checkout), { throwIfNoEntry: false }));
}

export function beginSetup(home: string, checkout: string) {
  writePrivate(marker(home, checkout), "");
}

export function clearSetupMarker(home: string, checkout: string) {
  if (incompleteCheckout(home, checkout)) {
    rmSync(marker(home, checkout));
  }
}

function fingerprint({ repo, setup }: BootstrapProject, fork?: ForkHead) {
  const { dev, ino } = lstatSync(path.join(repo, ".git"), { bigint: true });
  const origin = fork ? [pullName(fork.pr), fork.head] : [];
  return digest([realpathSync(repo), String(dev), String(ino), setup, ...origin]);
}

function writePrivate(file: string, data: string) {
  const temp = `${file}.${crypto.randomUUID()}`;
  writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Cannot read ${BOOTSTRAP_FILE} as JSON`);
  }
}

function projects(file: string): Json {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    return {};
  }
  if (!stat.isFile()) {
    throw new Error(`${file} must be a regular file`);
  }
  const raw = parse(readFileSync(file, "utf8"));
  if (!isJson(raw) || !Object.keys(raw).every((key) => path.isAbsolute(key))) {
    throw new Error(`${file} must map absolute Git checkout paths to setup objects`);
  }
  return raw;
}

function readProject(home: string, repo: string, json?: string): BootstrapProject {
  const file = path.resolve(home, BOOTSTRAP_FILE);
  const all = projects(file);
  if (json !== undefined) {
    approvalPath(home, repo);
    all[repo] = parseSetup(parse(json));
    writePrivate(file, jsonText(all));
  }
  const setup = parseSetup(Object.hasOwn(all, repo) ? all[repo] : {});
  return { repo, path: file, setup };
}

export async function bootstrapRoot(cwd: string) {
  const { code, stdout } = await run(["git", "rev-parse", "--show-toplevel"], { cwd });
  if (code !== 0) {
    throw new Error("Choose a folder inside the source Git checkout");
  }
  const common = await run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd,
  });
  const commonPath = common.code === 0 ? common.stdout.replace(/\n$/u, "") : "";
  const root =
    commonPath && path.basename(commonPath) === ".git"
      ? path.dirname(commonPath)
      : stdout.replace(/\n$/u, "");
  return realpathSync(root);
}

export async function bootstrapProject(home: string, cwd: string, json?: string) {
  const repo = await bootstrapRoot(cwd);
  const project = readProject(home, repo, json);
  if (project.setup.copy.length || project.setup.commands.length) {
    approvalPath(home, repo);
  }
  return project;
}

export function revokeBootstrap(home: string, repo: string) {
  if (lstatSync(home, { throwIfNoEntry: false })) {
    rmSync(approvalPath(home, repo), { force: true });
  }
}

export class BootstrapRequiredError extends Error {
  readonly project: BootstrapProject;
  readonly key: string;

  constructor(project: BootstrapProject, fork?: ForkHead) {
    super(
      fork
        ? `Worktree setup for ${pullName(fork.pr)}, which comes from a fork, needs approval in an open Pan app.`
        : `Worktree setup needs approval. Run pan bootstrap in ${JSON.stringify(project.repo)} on the host, then retry.`,
    );
    this.name = "BootstrapRequiredError";
    this.project = { ...project, ...(fork && { fork }) };
    this.key = fingerprint(project, fork);
  }

  approve(home: string) {
    const { repo, fork } = this.project;
    if (fingerprint(readProject(home, repo), fork) !== this.key) {
      return false;
    }
    const file = approvalPath(home, repo, fork);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writePrivate(file, this.key);
    return true;
  }
}

/** Where setup is configured, and for whom it runs. */
export interface SetupHost {
  home: string;
  /** full runs it unapproved, but never on a fork's code */
  permissions: PermissionMode;
}

/** The project's setup, only as last approved where that is needed. */
export function approvedBootstrap({ home, permissions }: SetupHost, repo: string, fork?: ForkHead) {
  const project = readProject(home, realpathSync(repo));
  const { setup } = project;
  if (!setup.copy.length && !setup.commands.length) {
    return null;
  }
  if (permissions === "full" && !fork) {
    return setup;
  }
  const file = approvalPath(home, project.repo, fork);
  const regular = lstatSync(file, { throwIfNoEntry: false });
  if (!regular || readFileSync(file, "utf8") !== fingerprint(project, fork)) {
    throw new BootstrapRequiredError(project, fork);
  }
  return setup;
}
