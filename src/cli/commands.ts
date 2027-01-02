import { userInfo } from "node:os";
import nodePath from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";

import { wsUrl } from "../client/client.ts";
import { configPath, filledConfigFile, loadConfig } from "../core/config.ts";
import { painter } from "../shared/ansi.ts";
import { editorArgv, maskedMcpServers, maskedProfile, terminalEnv } from "../shared/env.ts";
import { amphetamineLine, ID_LOOKUP, matchSessionId } from "../shared/format.ts";
import {
  HANDOFF_WORKERS,
  isHandoffWorkers,
  isImgProvider,
  isPermissionMode,
  isProvider,
  isWorktreeMode,
  parseAgent,
  WORKTREE_MODES,
} from "../shared/modes.ts";
import { VERSION } from "../shared/version.ts";
import type {
  Group,
  Config,
  HandoffWorkers,
  OrchestrateRequest,
  PanClient,
  PermissionMode,
  ProviderId,
  PruneResult,
  StartRequest,
  StartResult,
  WorktreeMode,
} from "../types.ts";
import { reviewBootstrap } from "./bootstrap.ts";
import {
  daemonVersion,
  ensureHost,
  healthy,
  killHost,
  liveDaemon,
  NO_HOST,
  restartDaemon,
  startDaemon,
} from "./daemon.ts";
import { launchDesktop } from "./desktop.ts";
import type { Host } from "./host.ts";
import { update } from "./install.ts";
import {
  answerText,
  groupRef,
  groupTable,
  hitLines,
  markdown,
  pendingLines,
  profileTable,
  sessionTable,
  transcriptLines,
  usageLines,
} from "./output.ts";
import { updateAgents } from "./update-agents.ts";
import {
  defaultSettingsPath,
  type VscodeAction,
  type VscodeTarget,
  vscodeRemove,
  vscodeSetup,
  vscodeStatus,
} from "./vscode.ts";
import { COLOR, follow, out, startWatch, watch } from "./watch.ts";

type CommandGroup = "sessions" | "multi-agent" | "one-shot" | "info" | "internal";

const GROUPS: CommandGroup[] = ["sessions", "multi-agent", "one-shot", "info", "internal"];

interface CommandInfo {
  group: CommandGroup;
  /** what follows the command name in its usage line */
  args: string;
  about: string;
}

interface ConfigCommand extends CommandInfo {
  noConfig?: false;
  run: (argv: string[], config: Config) => Promise<void>;
}

interface RawCommand extends CommandInfo {
  noConfig: true;
  run: (argv: string[]) => Promise<void>;
}

export type Command = ConfigCommand | RawCommand;

/** Bad arguments: reported with the command's usage line. */
class UsageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UsageError";
  }
}

function parse<const T extends ParseArgsOptionsConfig>(argv: string[], options: T) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

function list(value: unknown) {
  if (Array.isArray(value)) {
    return value.flatMap((v) => String(v).split(","));
  }
  return typeof value === "string" ? value.split(",") : [];
}

function text(positionals: string[]) {
  const joined = positionals.join(" ").trim();
  if (!joined) {
    throw new UsageError("missing prompt text");
  }
  return joined;
}

/** A command's session-id argument, checked before any host is started. */
function idArg(value: string | undefined) {
  if (!value) {
    throw new UsageError("missing session ID");
  }
  return value;
}

function outLines(lines: string[]) {
  for (const line of lines) {
    out(line);
  }
}

/** Session commands go through the host so sessions outlive this process. */
async function withHost(config: Config, fn: (client: PanClient) => Promise<void>) {
  const client = await ensureHost(config);
  try {
    await fn(client);
  } finally {
    client.close();
  }
}

/** One-shot commands use the host when it runs, otherwise an in-process core. */
async function withAny(config: Config, fn: (client: PanClient) => Promise<void>) {
  if (await healthy(config)) {
    return withHost(config, fn);
  }
  const { Pan } = await import("../core/pan.ts");
  const pan = new Pan({ config: { ...config, bridge: false } });
  try {
    await fn(pan);
  } finally {
    await pan.dispose();
  }
  return undefined;
}

const CLI_ID_OPTIONS = { listHint: "`pan ls` lists them" } as const;

async function allSessions(client: PanClient) {
  return client.sessions({ limit: ID_LOOKUP });
}

async function resolveId(client: PanClient, id: string) {
  return matchSessionId(await allSessions(client), id, CLI_ID_OPTIONS);
}

async function resolveIds(client: PanClient, ids: string[]) {
  const sessions = await allSessions(client);
  return ids.map((id) => matchSessionId(sessions, id, CLI_ID_OPTIONS));
}

/** The one group whose id starts with what follows `g:`. */
function groupOf(groups: Group[], ref: string) {
  const [group, ...more] = groups.filter((g) => g.id.startsWith(ref.slice(2)));
  if (!group || more.length > 0) {
    const found = group ? `${more.length + 1} groups match` : "no group";
    throw new Error(`${found} "${ref}"; \`pan groups\` lists them`);
  }
  return group;
}

async function expandIds(client: PanClient, ids: string[]) {
  const groups = await client.groups();
  const expanded = ids.flatMap((id) => {
    if (!id.startsWith("g:")) {
      return [id];
    }
    return groupOf(groups, id).sessionIds;
  });
  return resolveIds(client, expanded);
}

const DEFAULT_WIDTH = 140;

interface LsFlags {
  n?: string | undefined;
  p?: string | undefined;
  s?: string | undefined;
  archived?: boolean | undefined;
}

const DEFAULT_COUNT = "40";

function countOf(value = DEFAULT_COUNT) {
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1) {
    throw new UsageError(`-n takes a count, not "${value}"`);
  }
  return count;
}

function sessionQuery(values: LsFlags) {
  return {
    limit: countOf(values.n),
    archived: Boolean(values.archived),
    ...(values.p ? { provider: providerOf(values.p) } : {}),
    ...(values.s ? { search: values.s } : {}),
  };
}

const ls: Command = {
  group: "sessions",
  args: "[-n N] [-p provider] [-s search] [--archived] [--json]",
  about: "sessions, most recent first; --archived lists archived ones instead",
  run: async (argv, config) => {
    const { values } = parse(argv, {
      n: { type: "string" },
      p: { type: "string" },
      s: { type: "string" },
      archived: { type: "boolean" },
      json: { type: "boolean" },
    });
    const query = sessionQuery(values);
    await withAny(config, async (client) => {
      const sessions = await client.sessions(query);
      if (values.json) {
        out(JSON.stringify(sessions, null, 2));
        return;
      }
      const all = await allSessions(client);
      const width = process.stdout.columns || DEFAULT_WIDTH;
      outLines(sessionTable({ items: sessions, all, width, color: COLOR }));
    });
  },
};

const search: Command = {
  group: "sessions",
  args: "[-p provider] [-C dir] [-n N] [--json] TEXT",
  about: "user and agent messages that contain TEXT, latest sessions first",
  run: async (argv, config) => {
    const { values, positionals } = parse(argv, {
      p: { type: "string" },
      C: { type: "string" },
      n: { type: "string" },
      json: { type: "boolean" },
    });
    const query = {
      query: text(positionals),
      limit: countOf(values.n),
      ...(values.p ? { provider: providerOf(values.p) } : {}),
      ...(values.C ? { cwd: nodePath.resolve(values.C) } : {}),
    };
    await withAny(config, async (client) => {
      const hits = await client.searchTranscripts(query);
      if (values.json) {
        out(JSON.stringify(hits, null, 2));
        return;
      }
      if (hits.length > 0) {
        outLines(hitLines({ items: hits, all: await allSessions(client), color: COLOR }));
      }
    });
  },
};

interface StartFlags {
  p?: string[] | undefined;
  C?: string | undefined;
  perm?: string | undefined;
  i?: string[] | undefined;
  worktree?: string | undefined;
  "read-only"?: boolean | undefined;
}

function providerOf(value: string): ProviderId {
  if (!isProvider(value)) {
    throw new UsageError(`unknown provider "${value}" (claude, codex, agy)`);
  }
  return value;
}

function permissionOf(value: string): PermissionMode {
  if (!isPermissionMode(value)) {
    throw new UsageError(`unknown permission mode "${value}" (ask, auto, full)`);
  }
  return value;
}

function worktreeOf(value: string): WorktreeMode {
  if (!isWorktreeMode(value)) {
    throw new UsageError(`unknown worktree mode "${value}" (${WORKTREE_MODES.join(", ")})`);
  }
  return value;
}

function startRequest(values: StartFlags, positionals: string[]): StartRequest {
  const agents = list(values.p).map(parseAgent);
  return {
    agents: agents.length > 0 ? agents : [{ profile: "claude" }],
    cwd: nodePath.resolve(values.C ?? process.cwd()),
    text: text(positionals),
    images: list(values.i).map((p) => nodePath.resolve(p)),
    ...(values.perm ? { permissions: permissionOf(values.perm) } : {}),
    ...(values.worktree === undefined ? {} : { worktree: worktreeOf(values.worktree) }),
    ...(values["read-only"] ? { readOnly: true } : {}),
  };
}

function printStart(result: StartResult) {
  if (result.group) {
    out(`group ${groupRef(result.group)}`);
  }
  for (const s of result.sessions) {
    out(`${s.profile}\t${s.id}`);
  }
  for (const e of result.errors) {
    out(`failed\t${e}`);
  }
  if (result.errors.length > 0) {
    process.exitCode = 1;
  }
}

const start: Command = {
  group: "sessions",
  args: "[-p claude,codex/MODEL@EFFORT,agy|all] [-C dir] [--perm ask|auto|full] [--worktree none|worktree] [--read-only] [-i image] [-w] PROMPT",
  about: "start sessions; several profiles make a group",
  run: async (argv, config) => {
    const { values, positionals } = parse(argv, {
      p: { type: "string", multiple: true },
      C: { type: "string" },
      perm: { type: "string" },
      i: { type: "string", multiple: true },
      w: { type: "boolean" },
      worktree: { type: "string" },
      "read-only": { type: "boolean" },
    });
    const request = startRequest(values, positionals);
    await withHost(config, async (client) => {
      const watcher = values.w ? startWatch(client, false) : null;
      const result = await client.start(request);
      printStart(result);
      if (watcher) {
        watcher.track(result.sessions.map((s) => s.id));
        await watcher.done;
      }
    });
  },
};

const send: Command = {
  group: "sessions",
  args: "ID[,ID|g:GROUP] [-i image] [-w] TEXT",
  about: "message one or more sessions",
  run: async (argv, config) => {
    const { values, positionals } = parse(argv, {
      i: { type: "string", multiple: true },
      w: { type: "boolean" },
    });
    const [first, ...rest] = positionals;
    const target = idArg(first);
    const message = { text: text(rest), images: list(values.i).map((p) => nodePath.resolve(p)) };
    await withHost(config, async (client) => {
      const ids = await expandIds(client, list(target));
      const watching = values.w ? watch(client, ids, false) : Promise.resolve();
      await client.send({ ids, ...message });
      await watching;
    });
  },
};

const show: Command = {
  group: "sessions",
  args: "ID [-f]",
  about: "print a transcript; -f keeps following live events",
  run: async (argv, config) => {
    const { values, positionals } = parse(argv, { f: { type: "boolean" } });
    const id = idArg(positionals[0]);
    if (values.f && !(await healthy(config))) {
      throw new Error("show -f follows live events through the host; start it with `pan serve`");
    }
    await withAny(config, async (client) => {
      const resolved = await resolveId(client, id);
      if (values.f) {
        await follow(client, resolved);
        return;
      }
      outLines(transcriptLines(await client.detail(resolved), COLOR));
    });
  },
};

/** Whether a command takes a session id as its first argument. */
export function takesId(command: CommandInfo) {
  return command.args.split(" ")[0] === "ID";
}

/** An option where the first argument goes; later ones may be free text that starts with a dash. */
const OPTION = /^--?[a-z]/iu;

function pruneText(verb: string, { removed, kept }: PruneResult) {
  if (removed.length === 0) {
    return `no merged worktrees to prune${kept > 0 ? ` (${kept} kept)` : ""}`;
  }
  const suffix = kept > 0 ? `\n(${kept} kept)` : "";
  return `${verb} ${removed.length}:\n${removed.join("\n")}${suffix}`;
}

/** A host command that prints the string it returns; an `ID` first argument may be a unique id prefix. */
function simple(
  info: CommandInfo,
  fn: (client: PanClient, args: string[]) => Promise<unknown>,
): ConfigCommand {
  return {
    ...info,
    run: async (argv, config) => {
      const [first, ...rest] = argv;
      if (first !== undefined && OPTION.test(first)) {
        throw new UsageError(`unknown option ${first}`);
      }
      const id = takesId(info) ? idArg(first) : "";
      await withHost(config, async (client) => {
        const args = id ? [await resolveId(client, id), ...rest] : argv;
        const result = await fn(client, args);
        if (typeof result === "string") {
          out(result);
        }
      });
    },
  };
}

interface Listing<T> extends Omit<CommandInfo, "args"> {
  load: (client: PanClient) => Promise<T>;
  lines: (data: T, client: PanClient) => Promise<string[]>;
}

/** A read-only command: aligned text, or with `--json` what the API returns. */
function listing<T>({ load, lines, ...info }: Listing<T>): Command {
  return {
    ...info,
    args: "[--json]",
    run: async (argv, config) => {
      const { values } = parse(argv, { json: { type: "boolean" } });
      await withAny(config, async (client) => {
        const data = await load(client);
        outLines(values.json ? [JSON.stringify(data, null, 2)] : await lines(data, client));
      });
    },
  };
}

const usage: Command = {
  group: "info",
  args: "[-r] [--json]",
  about: "provider limits; -r refreshes them",
  run: async (argv, config) => {
    const { values } = parse(argv, { r: { type: "boolean" }, json: { type: "boolean" } });
    await withAny(config, async (client) => {
      const reports = await client.usage(Boolean(values.r));
      outLines(
        values.json
          ? [JSON.stringify(reports, null, 2)]
          : reports.flatMap((r) => usageLines(r, COLOR)),
      );
    });
  },
};

const ask: Command = {
  group: "one-shot",
  args: "[-p profile,…] [-f file] [-i image] [-C dir] PROMPT",
  about: "one answer per agent",
  run: async (argv, config) => {
    const { values, positionals } = parse(argv, {
      p: { type: "string", multiple: true },
      f: { type: "string", multiple: true },
      i: { type: "string", multiple: true },
      C: { type: "string" },
    });
    const profiles = list(values.p);
    const req = {
      cwd: nodePath.resolve(values.C ?? process.cwd()),
      text: text(positionals),
      files: list(values.f).map((p) => nodePath.resolve(p)),
      images: list(values.i).map((p) => nodePath.resolve(p)),
    };
    await withAny(config, async (client) => {
      const requests =
        profiles.length > 0 ? profiles.map((profile) => ({ ...req, profile })) : [req];
      const results = await Promise.all(requests.map(async (r) => client.ask(r)));
      for (const r of results) {
        out(results.length > 1 ? `${answerText(r, COLOR)}\n` : markdown(r.text, COLOR));
      }
      if (results.some((r) => !r.ok)) {
        process.exitCode = 1;
      }
    });
  },
};

function imgProviderArg(value: string | undefined) {
  if (value === undefined) {
    return undefined;
  }
  if (!isImgProvider(value)) {
    throw new UsageError(`unknown img provider "${value}" (openrouter, agy)`);
  }
  return value;
}

const img: Command = {
  group: "one-shot",
  args: "[-p provider] [-m model]… [-o dir] [-a aspect] PROMPT",
  about: "generate images (OpenRouter or agy)",
  run: async (argv, config) => {
    const { values, positionals } = parse(argv, {
      p: { type: "string" },
      m: { type: "string", multiple: true },
      o: { type: "string" },
      a: { type: "string" },
    });
    const prompt = text(positionals);
    const provider = imgProviderArg(values.p);
    await withAny(config, async (client) => {
      const results = await client.img({
        prompt,
        ...(provider ? { provider } : {}),
        models: list(values.m),
        ...(values.o ? { dir: nodePath.resolve(values.o) } : {}),
        ...(values.a ? { aspectRatio: values.a } : {}),
      });
      for (const r of results) {
        out(r.path ?? `${r.model}: ${r.error}`);
      }
      if (results.some((r) => !r.path)) {
        process.exitCode = 1;
      }
    });
  },
};

const open: Command = {
  group: "sessions",
  args: "ID",
  about: "continue a session in its own CLI, interactively",
  run: async (argv, config) => {
    const id = idArg(argv[0]);
    const command = await (async () => {
      let result = null as Awaited<ReturnType<PanClient["terminal"]>> | null;
      await withAny(config, async (client) => {
        result = await client.terminal(await resolveId(client, id));
      });
      return result;
    })();
    if (!command) {
      return;
    }
    const proc = Bun.spawn(command.argv, {
      cwd: command.cwd,
      env: terminalEnv(command, process.env),
      stdio: ["inherit", "inherit", "inherit"],
    });
    process.exitCode = await proc.exited;
  },
};

/** Stop the host, then let the signal terminate the process as it would have without a handler. */
async function shutdown(host: Host, stop: (h: Host) => Promise<void>, signal: NodeJS.Signals) {
  try {
    await stop(host);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`pan: shutdown failed: ${message}\n`);
  } finally {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  }
}

async function serveForeground(config: Config) {
  const { startHost, stopHost } = await import("./host.ts");
  const host = startHost(config);
  out(`pan listening on ${host.server.url.href} (ws: ${wsUrl(host.info.port)})`);
  /** the first signal's shutdown: a repeated one while it drains changes nothing */
  let stopping: Promise<void> | null = null;
  const onSignal = (signal: NodeJS.Signals) => {
    stopping ??= shutdown(host, stopHost, signal);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  await new Promise(() => undefined);
}

async function serveBackground(config: Config, restart: boolean) {
  if (restart) {
    const info = await restartDaemon(config);
    out(`pan host restarted (pid ${info.pid}, port ${info.port})`);
    return;
  }
  const { info, started } = await startDaemon(config);
  const label = started ? "started" : "already running";
  out(`pan host ${label} (pid ${info.pid}, port ${info.port})`);
}

const serveCmd: Command = {
  group: "internal",
  args: "[-d|--daemon] [--restart]",
  about: "run the host (foreground by default, -d for background, --restart to bounce)",
  run: async (argv, config) => {
    const { values, positionals } = parse(argv, {
      daemon: { type: "boolean", short: "d" },
      restart: { type: "boolean" },
    });
    if (positionals.length) {
      throw new UsageError(`unexpected argument "${positionals[0]}"`);
    }
    if (values.restart || values.daemon) {
      await serveBackground(config, Boolean(values.restart));
      return;
    }
    await serveForeground(config);
  },
};

const discover: Command = {
  group: "internal",
  args: "",
  about: "print the running host's port, version and token as JSON",
  run: async (_argv, config) => {
    const info = await liveDaemon(config.home);
    if (!info) {
      throw new Error(NO_HOST);
    }
    const version = await daemonVersion(info);
    out(JSON.stringify({ port: info.port, version, token: info.token }));
  },
};

function hostFlag(arg: string) {
  return arg === "--host" || arg.startsWith("--host=");
}

const TUI_ONLY = "--host is only supported with the TUI";

function tuiHost(argv: string[]) {
  if (!argv.some(hostFlag)) {
    return undefined;
  }
  const [flag = "", value] = argv;
  const separate = flag === "--host";
  const alias = separate ? value : flag.slice("--host=".length);
  if (!alias) {
    throw new UsageError("missing host alias");
  }
  if (!hostFlag(flag) || argv.length > (separate ? 2 : 1)) {
    throw new UsageError(TUI_ONLY);
  }
  return alias;
}

const tui: Command = {
  group: "sessions",
  args: "[--host ALIAS]",
  about: "the terminal UI (the default)",
  noConfig: true,
  run: async (argv) => {
    const host = tuiHost(argv);
    if (!host && argv.length) {
      throw new UsageError("unexpected TUI argument");
    }
    const { runTerminal } = await import("./terminal.ts");
    await runTerminal(host);
  },
};

interface ChestratorFlags {
  p?: string | undefined;
  m?: string | undefined;
  effort?: string | undefined;
  perm?: string | undefined;
  "max-agents"?: string | undefined;
  C?: string | undefined;
  i?: string[] | undefined;
  "no-wait"?: boolean | undefined;
}

function maxAgentsArg(value: string | undefined) {
  if (value === undefined) {
    return undefined;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new UsageError(`--max-agents takes an integer >= 1, not "${value}"`);
  }
  return n;
}

function chestratorRequest(values: ChestratorFlags, positionals: string[]): OrchestrateRequest {
  const maxAgents = maxAgentsArg(values["max-agents"]);
  const images = list(values.i).map((p) => nodePath.resolve(p));
  return {
    cwd: nodePath.resolve(values.C ?? process.cwd()),
    text: text(positionals),
    ...(images.length > 0 ? { images } : {}),
    ...(values.p ? { profile: values.p } : {}),
    ...(values.m ? { model: values.m } : {}),
    ...(values.effort ? { effort: values.effort } : {}),
    ...(values.perm ? { permissions: permissionOf(values.perm) } : {}),
    ...(maxAgents === undefined ? {} : { maxAgents }),
  };
}

const chestrator: Command = {
  group: "multi-agent",
  args: "[-p profile] [-m model] [--effort level] [--perm ask|auto|full] [--max-agents N] [-C dir] [-i image] [--no-wait] PROMPT",
  about: "launch a panchestrator session that coordinates worker agents",
  run: async (argv, config) => {
    const { values, positionals } = parse(argv, {
      p: { type: "string" },
      m: { type: "string" },
      effort: { type: "string" },
      perm: { type: "string" },
      "max-agents": { type: "string" },
      C: { type: "string" },
      i: { type: "string", multiple: true },
      "no-wait": { type: "boolean" },
    });
    const request = chestratorRequest(values, positionals);
    await withHost(config, async (client) => {
      const watcher = values["no-wait"] ? null : startWatch(client, false);
      const session = await client.orchestrate(request);
      out(`orchestrator\t${session.id}`);
      if (watcher) {
        watcher.track([session.id]);
        await watcher.done;
      }
    });
  },
};

type AmphetamineAction = "" | "on" | "off" | "status";

function amphetamineAction(positionals: string[]): AmphetamineAction {
  const arg = (positionals[0] ?? "").toLowerCase();
  if (
    positionals.length <= 1 &&
    (arg === "" || arg === "on" || arg === "off" || arg === "status")
  ) {
    return arg;
  }
  throw new UsageError("expected on, off, or status");
}

const amphetamineCmd: Command = {
  group: "info",
  args: "[on|off|status]",
  about: "keep Mac awake while pan runs (toggle; lid-closed too with sudoers pmset rule)",
  run: async (argv, config) => {
    const action = amphetamineAction(parse(argv, {}).positionals);
    const user = userInfo().username;
    if ((action === "status" || action === "off") && !(await healthy(config))) {
      out(amphetamineLine({ active: false, lidClosed: false }, user));
      return;
    }
    await withHost(config, async (client) => {
      const current = await client.amphetamine();
      if (action === "status") {
        out(amphetamineLine(current, user));
        return;
      }
      const next = await client.amphetamine(action ? action === "on" : !current.active);
      out(amphetamineLine(next, user));
    });
  },
};

const MAX_PORT = 65_535;

function vscodeAction(positionals: string[]): VscodeAction {
  const [action = "setup", ...more] = positionals;
  if (more.length === 0 && (action === "setup" || action === "remove" || action === "status")) {
    return action;
  }
  throw new UsageError("expected setup, remove or status");
}

function portOf(value: string) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
    throw new UsageError(`--port expects 1-${MAX_PORT}, got "${value}"`);
  }
  return port;
}

async function runVscode(action: VscodeAction, target: VscodeTarget, config: Config, port: number) {
  if (action === "setup") {
    return vscodeSetup(config, target, port);
  }
  return action === "remove" ? vscodeRemove(target) : vscodeStatus(config, target);
}

const vscodeCmd: Command = {
  group: "info",
  args: "[setup|remove|status] [--settings PATH] [--name NAME] [--port PORT]",
  about: "add pan to VS Code's remote agent hosts (default), remove it, or check it",
  run: async (argv, config) => {
    const { values, positionals } = parse(argv, {
      settings: { type: "string" },
      name: { type: "string" },
      port: { type: "string" },
    });
    const action = vscodeAction(positionals);
    if (values.port !== undefined && action !== "setup") {
      throw new UsageError("--port only applies to setup");
    }
    const target: VscodeTarget = {
      settings: nodePath.resolve(values.settings ?? defaultSettingsPath()),
      name: values.name ?? "pan",
    };
    const port = values.port === undefined ? config.port : portOf(values.port);
    outLines(await runVscode(action, target, config, port));
  },
};

const kill: Command = {
  group: "internal",
  args: "",
  about: "stop the host and its sessions",
  run: async (_argv, config) => {
    const info = await killHost(config);
    out(info ? `pan host stopped (pid ${info.pid})` : "no pan host is running");
  },
};

const version: Command = {
  group: "info",
  args: "",
  about: "this CLI's version and the running host's",
  run: async (_argv, config) => {
    out(`pan ${VERSION}`);
    const running = await liveDaemon(config.home);
    out(running ? `host ${await daemonVersion(running)}` : "host not running");
  },
};

async function writeFilledConfig() {
  const { path, content } = await filledConfigFile();
  await Bun.write(path, `${JSON.stringify(content, null, 2)}\n`);
  return path;
}

async function openInEditor(path: string) {
  const proc = Bun.spawn(editorArgv(path, process.env), {
    stdio: ["inherit", "inherit", "inherit"],
  });
  return proc.exited;
}

async function editConfig(write: boolean) {
  const path = configPath();
  if (write || !(await Bun.file(path).exists())) {
    await writeFilledConfig();
  }
  const code = await openInEditor(path);
  if (code !== 0) {
    process.exitCode = code;
    return;
  }
  await loadConfig();
}

const configCmd: Command = {
  group: "info",
  args: "[--write] [--edit]",
  about: "show config with defaults; --write saves it, --edit opens it in $VISUAL/$EDITOR",
  noConfig: true,
  run: async (argv) => {
    const { values } = parse(argv, { write: { type: "boolean" }, edit: { type: "boolean" } });
    if (values.edit) {
      await editConfig(Boolean(values.write));
      return;
    }
    if (values.write) {
      out(`wrote ${await writeFilledConfig()}`);
      return;
    }
    const { path, exists, content } = await filledConfigFile();
    const shown = {
      ...content,
      profiles: content.profiles.map(maskedProfile),
      mcpServers: maskedMcpServers(content.mcpServers),
    };
    process.stderr.write(exists ? `${path}\n` : `${path} (missing)\n`);
    process.stdout.write(`${JSON.stringify(shown, null, 2)}\n`);
  },
};

const TAGLINE = "pan — Claude Code, Codex and Antigravity sessions in one place";

function commandOf(name: string) {
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) {
    throw new Error(`unknown command "${name}"; \`pan help\` lists them`);
  }
  return command;
}

function usageLine(name: string, command: Command) {
  return `usage: pan ${name}${command.args ? ` ${command.args}` : ""}`;
}

function commandHelp(name: string) {
  const command = commandOf(name);
  return `${usageLine(name, command)}\n\n${command.about}`;
}

function helpText() {
  const paint = painter(COLOR);
  const entries = Object.entries(COMMANDS);
  const width = Math.max(...entries.map(([name]) => name.length));
  const sections = GROUPS.flatMap((group) => [
    "",
    paint(group, "bold"),
    ...entries
      .filter(([, c]) => c.group === group)
      .map(([name, c]) => `  ${name.padEnd(width)}  ${c.about}`),
  ]);
  return [TAGLINE, ...sections, "", "`pan COMMAND --help` prints its usage."].join("\n");
}

const help: Command = {
  group: "info",
  args: "[COMMAND]",
  about: "this list, or one command's usage",
  noConfig: true,
  run: async (argv) => {
    out(argv[0] ? commandHelp(argv[0]) : helpText());
    return Promise.resolve();
  },
};

/** `pan model ID NAME`, `pan effort ID LEVEL`: one setting of one session, from its next turn. */
/** The command, refusing an ID without its second argument (named `value`) before a host starts. */
function withSecond(command: ConfigCommand, value: string): ConfigCommand {
  return {
    ...command,
    run: async (argv, config) => {
      if (argv[0] && !argv[1]) {
        throw new UsageError(`missing ${value}`);
      }
      await command.run(argv, config);
    },
  };
}

function settingCommand(name: "model" | "effort", value: string): Command {
  const info: CommandInfo = {
    group: "sessions",
    args: `ID ${value}`,
    about: `the session's ${name} from its next turn`,
  };
  return withSecond(
    simple(info, async (c, a) => c.configure({ id: a[0] ?? "", [name]: a[1] })),
    value,
  );
}

const permInfo: CommandInfo = {
  group: "sessions",
  args: "ID MODE",
  about: "the session's permission mode (ask, auto, full), kept when it resumes",
};

const setPerm = simple(permInfo, async (c, a) =>
  c.configure({ id: a[0] ?? "", permissions: permissionOf(a[1] ?? "") }),
);

/** A bad mode fails before a host starts. */
const perm = withSecond(
  {
    ...setPerm,
    run: async (argv, config) => {
      if (argv[0]) {
        permissionOf(argv[1] ?? "");
      }
      await setPerm.run(argv, config);
    },
  },
  "MODE",
);

const allow = withSecond(
  simple(
    {
      group: "sessions",
      args: "ID P1,P2|all",
      about: "the orchestrator's allowed worker profiles, kept when it resumes",
    },
    async (c, a) => c.configure({ id: a[0] ?? "", allowedProfiles: list(a[1]) }),
  ),
  "PROFILES",
);

const run = withSecond(
  simple(
    {
      group: "sessions",
      args: "ID NAME [ARGS]",
      about: "run one of the session's commands or skills (/compact, …) as a turn",
    },
    async (c, a) =>
      c.runCommand({
        id: a[0] ?? "",
        name: (a[1] ?? "").replace(/^\//u, ""),
        args: a.slice(2).join(" "),
      }),
  ),
  "NAME",
);

function archiveCommand(archived: boolean): Command {
  return {
    group: "sessions",
    args: "ID...",
    about: archived
      ? "archive sessions and their descendants (hide from default list)"
      : "unarchive sessions and their descendants",
    run: async (argv, config) => {
      const { positionals } = parse(argv, {});
      if (positionals.length === 0) {
        throw new UsageError("missing session ID");
      }
      await withAny(config, async (client) => {
        const ids = await resolveIds(client, positionals);
        const affected = await client.archive({ ids, archived });
        out(`${archived ? "archived" : "unarchived"} ${affected.length}`);
      });
    },
  };
}

const curate: Command = {
  group: "sessions",
  args: "FILTER|all",
  about: "rename matching sessions using the handyman model",
  run: async (argv, config) => {
    const { positionals } = parse(argv, {});
    const filter = positionals.join(" ").trim();
    if (!filter) {
      throw new UsageError("missing filter (use `all` for every session)");
    }
    await withAny(config, async (client) => {
      const { entries } = await client.curate({ filter });
      for (const entry of entries) {
        if (entry.error) {
          process.stderr.write(`${entry.id}\tfailed: ${entry.error}\n`);
        } else {
          out(`${entry.id}\t${entry.name ?? ""}`);
        }
      }
      if (entries.some((e) => e.error !== null)) {
        process.exitCode = 1;
      }
    });
  },
};

export function workersOf(value: string): HandoffWorkers {
  if (!isHandoffWorkers(value)) {
    throw new UsageError(`unknown --workers mode "${value}" (${HANDOFF_WORKERS.join(", ")})`);
  }
  return value;
}

function readWorkersFlag(argv: string[], index: number) {
  const arg = argv[index] ?? "";
  if (arg === "--workers") {
    return { workers: workersOf(argv[index + 1] ?? ""), step: 2 };
  }
  if (arg.startsWith("--workers=")) {
    return { workers: workersOf(arg.slice("--workers=".length)), step: 1 };
  }
  return null;
}

function extractWorkers(argv: string[]) {
  const rest: string[] = [];
  let workers: HandoffWorkers | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const flag = rest.length < 2 ? readWorkersFlag(argv, index) : null;
    if (flag) {
      ({ workers } = flag);
      index += flag.step - 1;
    } else if (rest.length < 2 && OPTION.test(arg)) {
      throw new UsageError(`unknown option ${arg}`);
    } else {
      rest.push(arg);
    }
  }
  return { workers, rest };
}

const handoff: Command = {
  group: "multi-agent",
  args: "ID [--workers same-profile|all|none] PROFILE [INSTRUCTION]",
  about: "continue a session's task in another agent",
  run: async (argv, config) => {
    const { workers, rest } = extractWorkers(argv);
    const id = idArg(rest[0]);
    const profile = rest[1] ?? "";
    if (!profile) {
      throw new UsageError("missing profile");
    }
    const instruction = rest.slice(2).join(" ");
    await withHost(config, async (client) => {
      const session = await client.handoff({
        from: await resolveId(client, id),
        to: profile,
        instruction,
        ...(workers ? { workers } : {}),
      });
      out(`${session.profile}\t${session.id}`);
    });
  },
};

export const COMMANDS: Record<string, Command> = {
  tui,
  desktop: {
    group: "sessions",
    args: "",
    about: "open the desktop app, installing if missing (also pan --desktop)",
    run: async (argv, config) => {
      if (argv.length) {
        throw new UsageError("desktop takes no arguments");
      }
      await launchDesktop(config);
    },
  },
  ls,
  search,
  new: start,
  send,
  show,
  open,
  stop: {
    group: "sessions",
    args: "ID [--cascade]",
    about: "interrupt the current turn (--cascade also stops an orchestrator's workers)",
    run: async (argv, config) => {
      const { values, positionals } = parse(argv, { cascade: { type: "boolean" } });
      const [id] = positionals;
      if (!id) {
        throw new UsageError("missing session ID");
      }
      await withHost(config, async (client) => {
        await client.interrupt(
          await resolveId(client, id),
          values.cascade ? { cascade: true } : undefined,
        );
      });
    },
  },
  model: settingCommand("model", "NAME"),
  effort: settingCommand("effort", "LEVEL"),
  perm,
  allow,
  run,
  rename: simple(
    {
      group: "sessions",
      args: "ID [NAME]",
      about: "the session's name in lists, instead of its text; without NAME clears it",
    },
    async (c, a) => c.rename({ id: a[0] ?? "", name: a.slice(1).join(" ") }),
  ),
  archive: archiveCommand(true),
  unarchive: archiveCommand(false),
  curate,
  release: simple(
    { group: "sessions", args: "ID", about: "stop pan's process for a session" },
    async (c, a) => c.release(a[0] ?? ""),
  ),
  prune: {
    group: "sessions",
    args: "[--dry-run]",
    about: "remove clean, unused pan worktrees and branches already merged into their base",
    run: async (argv, config) => {
      const { values, positionals } = parse(argv, { "dry-run": { type: "boolean" } });
      if (positionals.length > 0) {
        throw new UsageError("unexpected argument");
      }
      await withHost(config, async (client) => {
        out(
          values["dry-run"]
            ? pruneText("would prune", await client.previewPrune())
            : pruneText("pruned", await client.pruneWorktrees()),
        );
      });
    },
  },
  pending: listing({
    group: "sessions",
    about: "permission requests and questions waiting for you",
    load: async (c) => c.pending(),
    lines: async (prompts, c) =>
      prompts.length > 0
        ? pendingLines({ items: prompts, all: await allSessions(c), color: COLOR })
        : [],
  }),
  answer: simple(
    {
      group: "sessions",
      args: "ID PROMPT_ID OPTION_ID [TEXT]",
      about: "answer a permission request or question (`pan pending` lists them)",
    },
    async (c, a) =>
      c.answer({
        sessionId: a[0] ?? "",
        promptId: a[1] ?? "",
        optionId: a[2] ?? "",
        ...(a[3] ? { text: a.slice(3).join(" ") } : {}),
      }),
  ),
  groups: listing({
    group: "multi-agent",
    about: "multi-agent launches",
    load: async (c) => c.groups(),
    lines: async (groups, c) =>
      groupTable({ items: groups, all: await allSessions(c), color: COLOR }),
  }),
  chestrator,
  handoff,
  consult: simple(
    {
      group: "multi-agent",
      args: "ID PROFILE[,PROFILE] [QUESTION]",
      about: "ask other agents about a session; answers go back to it",
    },
    async (c, a) => {
      const results = await c.consult({
        id: a[0] ?? "",
        profiles: list(a[1]),
        question: a.slice(2).join(" "),
        deliver: true,
      });
      return results.map((r) => answerText(r, COLOR)).join("\n\n");
    },
  ),
  ask,
  img,
  usage,
  profiles: listing({
    group: "info",
    about: "configured agent profiles",
    load: async (c) => c.profiles(),
    lines: async (profiles) => Promise.resolve(profileTable(profiles, COLOR)),
  }),
  config: configCmd,
  bootstrap: {
    group: "info",
    args: "[--revoke]",
    about: "review this project's entry in $PAN_HOME/bootstrap.json or revoke approval",
    noConfig: true,
    run: async (argv) => {
      const { values, positionals } = parse(argv, { revoke: { type: "boolean" } });
      if (positionals.length > 0) {
        throw new UsageError("unexpected argument");
      }
      await reviewBootstrap(Boolean(values.revoke));
    },
  },
  amphetamine: amphetamineCmd,
  vscode: vscodeCmd,
  version,
  update: {
    group: "info",
    args: "[core|desktop|agents]",
    about: "update installed Pan components, install core or desktop, or update agent CLIs",
    noConfig: true,
    run: async (args) => {
      const [target] = args;
      if (target === "agents" && args.length === 1) {
        return updateAgents();
      }
      if (args.length > 1 || (target !== undefined && target !== "core" && target !== "desktop")) {
        throw new UsageError("expected core, desktop or agents");
      }
      await update(target);
    },
  },
  help,
  serve: serveCmd,
  discover,
  kill,
};

const HELP_FLAGS = new Set(["--help", "-h"]);
const VERSION_FLAGS = new Set(["--version", "-v"]);

function beforeSeparator(argv: string[]) {
  const end = argv.indexOf("--");
  return end === -1 ? argv : argv.slice(0, end);
}

function wantsHelp(argv: string[]) {
  return beforeSeparator(argv).some((arg) => HELP_FLAGS.has(arg));
}

function withUsage(error: unknown, name: string, command: Command) {
  if (!(error instanceof UsageError)) {
    return error;
  }
  return new Error(`${error.message}\n${usageLine(name, command)}`, { cause: error });
}

const FREE_TEXT = new Set(["rename", "run", "answer", "handoff", "consult"]);

function commandArgs(argv: string[]) {
  const [arg = "tui", ...rest] = hostFlag(argv[0] ?? "") ? ["tui", ...argv] : argv;
  const options = FREE_TEXT.has(arg) ? rest.slice(0, 1) : beforeSeparator(rest);
  if (arg !== "tui" && options.some(hostFlag)) {
    throw new UsageError(TUI_ONLY);
  }
  return { arg: arg === "--desktop" ? "desktop" : arg, rest };
}

export async function main(argv: string[]) {
  const { arg, rest } = commandArgs(argv);
  if (HELP_FLAGS.has(arg)) {
    out(helpText());
    return;
  }
  const name = VERSION_FLAGS.has(arg) ? "version" : arg;
  const command = commandOf(name);
  if (wantsHelp(rest)) {
    out(commandHelp(name));
    return;
  }
  try {
    await (command.noConfig ? command.run(rest) : command.run(rest, await loadConfig()));
  } catch (error) {
    throw withUsage(error, name, command);
  }
}
