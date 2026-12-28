import type {
  AskResult,
  HandoffWorkers,
  ImgProvider,
  ImgResult,
  PermissionMode,
  SessionInfo,
  ShellResult,
  StartRequest,
} from "../src/client/client.ts";
import { errorText } from "../src/shared/errors.ts";
import { parseHandoffArgs } from "../src/shared/slash.ts";
import type { Workspace } from "./desk.ts";

export const flows = ["ask", "consult", "handoff", "chestrator", "img", "shell"] as const;
export type Flow = (typeof flows)[number];
export interface Launch {
  flow: Flow;
  text: string;
  cwd: string;
  profiles: string[];
  images?: string[];
  permissions?: PermissionMode;
  workers?: HandoffWorkers;
  maxAgents?: number;
  allowedProfiles?: string[];
  provider?: ImgProvider;
  aspectRatio?: string;
}

export interface Run {
  id: string;
  flow: Flow;
  text: string;
  cwd: string;
  remote: string;
  profile?: string;
  output: string;
  result?: Result;
  busy?: boolean;
}

type Result =
  | { kind: "ask"; answer: AskResult }
  | { kind: "consult"; answers: AskResult[] }
  | { kind: "img"; images: ImgResult[] }
  | { kind: "session"; session: SessionInfo }
  | { kind: "shell"; status: string; failed: boolean }
  | { kind: "error"; message: string };

export function needsSource(flow: Flow) {
  return flow === "consult" || flow === "handoff";
}

export function source(desk: Workspace) {
  const { selected, detail, sessions } = desk.snapshot();
  return detail?.session ?? sessions.find((session) => session.id === selected);
}

export function folder(desk: Workspace, flow: Flow) {
  const { cwd } = desk.snapshot();
  return flow === "shell" || needsSource(flow) ? source(desk)?.cwd || cwd : cwd;
}

function targets(desk: Workspace, flow: Flow, arg: string) {
  if (flow === "handoff") {
    const { profile, instruction, workers } = parseHandoffArgs(arg);
    return {
      profiles: profile ? [profile] : [],
      text: instruction,
      ...(workers ? { workers } : {}),
    };
  }
  const head = arg.split(/\s/u, 1)[0] ?? "";
  const rest = arg.slice(head.length).trim();
  const names = head.split(",");
  const { profiles } = desk.snapshot();
  const named = flow === "ask" && names.every((name) => profiles.some((p) => p.id === name));
  if (needsSource(flow) || named) {
    return { profiles: names, text: rest };
  }
  return { profiles: [], text: arg };
}

function command(raw: string) {
  const prefix = raw.startsWith("!") ? "!" : (raw.split(/\s/u, 1)[0] ?? "");
  const flow = prefix === "!" ? "shell" : flows.find((name) => prefix === `/${name}`);
  if (!flow) {
    throw new Error("unknown workflow");
  }
  return { flow, arg: raw.slice(prefix.length).trim() };
}

function parseWorkflow(desk: Workspace, request: StartRequest): Launch {
  const { flow, arg } = command(request.text.trim());
  const { host } = desk.snapshot();
  const permissions = flow === "chestrator" ? host?.panchestrator.permissions : undefined;
  return {
    flow,
    cwd: folder(desk, flow) || request.cwd,
    images: request.images,
    permissions: permissions ?? request.permissions,
    ...targets(desk, flow, arg),
  };
}

function validate(desk: Workspace, launch: Launch) {
  const { flow, text, images } = launch;
  const { connection } = desk.snapshot();
  if (connection !== "connected") {
    throw new Error(connection);
  }
  if (images?.length) {
    validateImages(flow, desk.snapshot().remote);
  }
  if (needsSource(flow)) {
    validateSource(desk, launch);
  } else if (!text) {
    throw new Error(flow === "shell" ? "usage · !command" : `usage · /${flow} prompt`);
  }
}

function validateImages(flow: Flow, remote: string) {
  if (remote) {
    throw new Error("images unavailable over ssh");
  }
  if (flow !== "ask" && flow !== "chestrator") {
    throw new Error(`images unavailable for ${flow}`);
  }
}

function validateSource(desk: Workspace, { flow, profiles }: Launch) {
  const session = source(desk);
  if (!session) {
    throw new Error("select a session first");
  }
  if (flow === "consult" && (session.transcriptOnly || session.busyElsewhere)) {
    throw new Error("session is read only");
  }
  if (!profiles[0] || (flow === "handoff" && profiles.length !== 1)) {
    throw new Error(`usage · /${flow} profile`);
  }
  validateProfiles(desk, flow, profiles);
}

function validateProfiles(desk: Workspace, flow: Flow, profiles: string[]) {
  const known = desk.snapshot().profiles;
  for (const id of profiles) {
    if (!known.some((p) => p.id === id) && !(flow === "consult" && id === "all")) {
      throw new Error(id ? `unknown profile · ${id}` : `usage · /${flow} profile`);
    }
  }
}

function shellStatus(result: ShellResult) {
  const exit = result.signal ?? `exit ${result.exitCode}`;
  const status = result.cancelled ? "cancelled" : exit;
  return result.truncated ? `${status} · truncated` : status;
}

function stillSelected(desk: Workspace, before: ReturnType<Workspace["snapshot"]>) {
  const { connection, selected, marked } = desk.snapshot();
  return connection === "connected" && selected === before.selected && marked === before.marked;
}

export class WorkflowRuns {
  private runs: Run[] = [];
  private readonly desk: Workspace;
  private readonly publish: (runs: Run[]) => void;

  constructor(desk: Workspace, publish: (runs: Run[]) => void) {
    this.desk = desk;
    this.publish = publish;
  }

  private show(runs: Run[]) {
    this.runs = runs;
    this.publish(runs);
  }

  private patch(id: string, changes: Partial<Run>) {
    this.show(this.runs.map((r) => (r.id === id ? { ...r, ...changes } : r)));
  }

  remove = (id: string) => this.show(this.runs.filter((run) => run.id !== id));

  private get shell() {
    return this.runs.find((r) => r.flow === "shell" && !r.result);
  }

  start(launch: Launch, restore?: () => void) {
    validate(this.desk, launch);
    const { flow, text, cwd, profiles } = launch;
    if (flow === "shell" && this.shell) {
      throw new Error("shell already running");
    }
    this.desk.dismiss();
    const { remote } = this.desk.snapshot();
    const names = flow === "ask" && profiles.length ? profiles : [profiles.join(", ") || undefined];
    const runs: Run[] = names.map((profile) => ({
      id: crypto.getRandomValues(new Uint32Array(4)).join("-"),
      flow,
      text,
      cwd,
      remote,
      profile,
      output: "",
    }));
    const previous = flow === "shell" ? this.runs.filter((r) => r.flow !== "shell") : this.runs;
    this.show([...runs, ...previous]);
    for (const run of runs) {
      void this.execute(run, launch, restore);
    }
  }

  private async execute(run: Run, launch: Launch, restore?: () => void) {
    const before = this.desk.snapshot();
    try {
      const result = await this.request(run, launch, before.selected);
      if (result.kind === "session" && stillSelected(this.desk, before)) {
        this.remove(run.id);
        await this.open(result.session.id);
        return;
      }
      this.patch(run.id, { result, busy: false });
    } catch (error) {
      restore?.();
      this.patch(run.id, {
        result: { kind: "error", message: errorText(error) },
        busy: false,
      });
    }
  }

  private async request(run: Run, launch: Launch, sourceId: string): Promise<Result> {
    const { api } = this.desk;
    const { profile, flow, text, cwd } = run;
    const { profiles, images, provider, aspectRatio } = launch;
    switch (flow) {
      case "ask": {
        return { kind: flow, answer: await api.ask({ profile, text, cwd, images, keep: true }) };
      }
      case "consult": {
        const answers = await api.consult({
          id: sourceId,
          profiles,
          question: text,
          deliver: true,
        });
        return { kind: flow, answers };
      }
      case "handoff":
      case "chestrator": {
        const session = await this.launchSession(launch, sourceId);
        return { kind: "session", session };
      }
      case "img": {
        return { kind: flow, images: await api.img({ prompt: text, provider, aspectRatio }) };
      }
      case "shell": {
        return await this.runShell(run);
      }
      default: {
        throw new Error("unknown workflow");
      }
    }
  }

  private async launchSession(launch: Launch, from: string) {
    const { flow, profiles, text, cwd, images, permissions, workers, maxAgents, allowedProfiles } =
      launch;
    const [profile] = profiles;
    const { api } = this.desk;
    if (flow === "handoff") {
      return api.handoff({
        agentOutput: this.desk.snapshot().agentOutput,
        from,
        to: profile ?? "",
        instruction: text,
        permissions,
        ...(workers ? { workers } : {}),
      });
    }
    return api.orchestrate({
      agentOutput: this.desk.snapshot().agentOutput,
      profile,
      text,
      cwd,
      images,
      permissions,
      maxAgents,
      allowedProfiles,
    });
  }

  private async runShell({ id, text, cwd }: Run): Promise<Result> {
    const { api } = this.desk;
    let output = "";
    const off = api.subscribe((event) => {
      if (event.type === "shell" && event.id === id) {
        output += event.chunk;
        this.patch(id, { output });
      }
    });
    try {
      const result = await api.shell({ id, command: text, cwd });
      const { stdout, stderr } = result;
      if (output.length < stdout.length + stderr.length) {
        this.patch(id, { output: [stdout.replace(/\n$/u, ""), stderr].filter(Boolean).join("\n") });
      }
      return {
        kind: "shell",
        status: shellStatus(result),
        failed: !result.cancelled && result.exitCode !== 0,
      };
    } finally {
      off();
      globalThis.dispatchEvent(new Event("pan-shell-ended"));
    }
  }

  private async open(id: string) {
    this.desk.mark([]);
    await this.desk.select(id);
  }

  async act(run: Run, action: "cancel" | "discard" | "keep" | "open") {
    if (run.busy || this.desk.snapshot().connection !== "connected") {
      return;
    }
    this.patch(run.id, { busy: true });
    try {
      await this.applyAction(run, action);
    } catch (error) {
      this.patch(run.id, { busy: false });
      this.desk.report(error);
    }
  }

  private async applyAction({ id, result }: Run, action: "cancel" | "discard" | "keep" | "open") {
    if (action === "cancel") {
      await this.desk.api.cancelShell(id);
    } else if (result?.kind === "ask" && result.answer.id) {
      await this.resolveAnswer(id, result.answer.id, action);
    } else if (result?.kind === "session") {
      this.remove(id);
      await this.open(result.session.id);
    }
  }

  private async resolveAnswer(id: string, answer: string, action: "discard" | "keep" | "open") {
    const { api } = this.desk;
    const before = this.desk.snapshot();
    await (action === "discard" ? api.discard(answer) : api.keep(answer));
    this.remove(id);
    if (action !== "discard") {
      await this.desk.refresh();
    }
    if (action === "open" && stillSelected(this.desk, before)) {
      await this.open(answer);
    }
  }

  escape = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.key !== "Escape" ||
      document.querySelector("dialog[open], main[inert], .thread-find, .thread-timeline")
    ) {
      return;
    }
    if (this.shell) {
      event.preventDefault();
      void this.act(this.shell, "cancel");
    }
  };

  cleanup = () => {
    for (const run of this.runs) {
      if (run.result?.kind === "ask" && run.result.answer.id) {
        void this.act(run, "discard");
      }
    }
    if (this.shell) {
      void this.act(this.shell, "cancel");
    }
  };
}

const active = new WeakMap<Workspace, WorkflowRuns>();

export function install(desk: Workspace, log: WorkflowRuns) {
  active.set(desk, log);
  globalThis.addEventListener("keydown", log.escape);
  globalThis.addEventListener("pagehide", log.cleanup);
  return () => {
    globalThis.removeEventListener("keydown", log.escape);
    globalThis.removeEventListener("pagehide", log.cleanup);
    active.delete(desk);
    log.cleanup();
  };
}

export async function runWorkflow(
  desk: Workspace,
  request: StartRequest,
  restore: () => void,
): Promise<boolean> {
  const log = active.get(desk);
  if (!log) {
    return false;
  }
  try {
    const launch = parseWorkflow(desk, request);
    log.start(launch, launch.flow === "shell" || launch.flow === "handoff" ? restore : undefined);
    return true;
  } catch (error) {
    desk.report(error);
    return false;
  }
}
