import type { AmphetamineState } from "../types.ts";

export interface AwakeProcess {
  kill: () => void;
  exited: Promise<number>;
}

export interface AwakeOps {
  platform: NodeJS.Platform;
  /** Reads `pmset -g` to check whether `SleepDisabled` is already 1. */
  readLidClosed: () => Promise<boolean>;
  /** Runs `sudo -n /usr/bin/pmset -a disablesleep 1`; true when passwordless sudoers is configured. */
  enableLidClosed: () => Promise<boolean>;
  /** Restores `pmset -a disablesleep 0`; true when sudo/pmset succeeded. */
  disableLidClosed: () => Promise<boolean>;
  /** Spawns a keep-awake child tied to `pid`; when `lidClosed`, restores `disablesleep 0` on exit/SIGTERM/SIGHUP. */
  spawn: (lidClosed: boolean, pid: number) => AwakeProcess;
}

export interface AmphetamineTransition {
  state: AmphetamineState;
  changed: boolean;
}

const OFF: AmphetamineState = { active: false, lidClosed: false };

const LID_SCRIPT = [
  "cleanup() {",
  '  kill "$pid" 2>/dev/null',
  "  /usr/bin/sudo -n /usr/bin/pmset -a disablesleep 0 >/dev/null 2>&1",
  "  exit 0",
  "}",
  "trap cleanup TERM INT HUP",
  '/usr/bin/caffeinate -dimsu -w "$1" &',
  "pid=$!",
  'wait "$pid"',
  "/usr/bin/sudo -n /usr/bin/pmset -a disablesleep 0 >/dev/null 2>&1",
].join("\n");

const SLEEP_DISABLED = /^\s*SleepDisabled\s+1\b/mu;

async function readSleepDisabled() {
  const proc = Bun.spawn(["/usr/bin/pmset", "-g"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return code === 0 && SLEEP_DISABLED.test(text);
}

async function runPmset(value: "0" | "1") {
  const proc = Bun.spawn(["/usr/bin/sudo", "-n", "/usr/bin/pmset", "-a", "disablesleep", value], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return (await proc.exited) === 0;
}

function spawnKeepAwake(lidClosed: boolean, pid: number): AwakeProcess {
  const cmd = lidClosed
    ? ["/bin/sh", "-c", LID_SCRIPT, "_", String(pid)]
    : ["/usr/bin/caffeinate", "-dimsu", "-w", String(pid)];
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  return { kill: () => proc.kill("SIGTERM"), exited: proc.exited };
}

function defaultAwakeOps(): AwakeOps {
  return {
    platform: process.platform,
    readLidClosed: readSleepDisabled,
    enableLidClosed: async () => runPmset("1"),
    disableLidClosed: async () => runPmset("0"),
    spawn: spawnKeepAwake,
  };
}

/** Keeps macOS awake via `caffeinate -dimsu` and, when sudoers allows, `pmset -a disablesleep 1`. */
export class Amphetamine {
  private readonly ops: AwakeOps;
  private readonly onDrop: (state: AmphetamineState) => void;
  private current: AmphetamineState = OFF;
  private proc: AwakeProcess | null = null;
  private ownsLidClosed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(onDrop: (state: AmphetamineState) => void, ops: AwakeOps = defaultAwakeOps()) {
    this.onDrop = onDrop;
    this.ops = ops;
  }

  state() {
    return this.current;
  }

  /** Serialized transition so concurrent enable/disable/dispose calls never overlap or leak pmset state. */
  async set(active: boolean): Promise<AmphetamineTransition> {
    const next = this.after(this.queue, active);
    this.queue = this.settle(next);
    return next;
  }

  async disable() {
    const result = await this.set(false);
    return result.state;
  }

  private async after(prev: Promise<void>, active: boolean) {
    await prev;
    return active ? this.enableNow() : this.disableNow();
  }

  // oxlint-disable-next-line class-methods-use-this -- isolates queue progression from caller rejection
  private async settle(promise: Promise<unknown>) {
    try {
      await promise;
    } catch {
      // caller observes rejection; queue continues for subsequent transitions
    }
  }

  private async enableNow(): Promise<AmphetamineTransition> {
    if (this.ops.platform !== "darwin") {
      throw new Error("amphetamine is only supported on macOS");
    }
    if (this.current.active) {
      return { state: this.current, changed: false };
    }
    const priorLid = await this.ops.readLidClosed();
    const owned = !priorLid && (await this.ops.enableLidClosed());
    const proc = await this.spawnOrRestore(owned);
    this.proc = proc;
    this.ownsLidClosed = owned;
    this.current = { active: true, lidClosed: priorLid || owned };
    void this.watchExit(proc);
    return { state: this.current, changed: true };
  }

  private async spawnOrRestore(owned: boolean) {
    try {
      return this.ops.spawn(owned, process.pid);
    } catch (error) {
      await this.rollbackLidClosed(owned);
      throw error;
    }
  }

  private async rollbackLidClosed(owned: boolean) {
    if (!owned || (await this.ops.disableLidClosed())) {
      return;
    }
    this.ownsLidClosed = true;
    this.current = { active: false, lidClosed: true };
    this.onDrop(this.current);
  }

  private async releaseLidClosed(owned: boolean) {
    if (!owned || (await this.ops.disableLidClosed())) {
      return;
    }
    this.current = { active: false, lidClosed: true };
    this.onDrop(this.current);
    throw new Error("failed to restore pmset disablesleep; run `sudo pmset -a disablesleep 0`");
  }

  private async disableNow(): Promise<AmphetamineTransition> {
    const { proc, ownsLidClosed } = this;
    const wasChanged = this.current.active || ownsLidClosed;
    this.proc = null;
    if (proc) {
      proc.kill();
      await proc.exited;
    }
    await this.releaseLidClosed(ownsLidClosed);
    this.ownsLidClosed = false;
    this.current = OFF;
    return { state: OFF, changed: wasChanged };
  }

  private async watchExit(proc: AwakeProcess) {
    await proc.exited;
    const next = this.afterDrop(this.queue, proc);
    this.queue = this.settle(next);
    await next;
  }

  private async afterDrop(prev: Promise<void>, proc: AwakeProcess) {
    await prev;
    await this.dropNow(proc);
  }

  private async dropNow(proc: AwakeProcess) {
    if (this.proc !== proc) {
      return;
    }
    const { ownsLidClosed } = this;
    this.proc = null;
    const restored = ownsLidClosed ? await this.ops.disableLidClosed() : true;
    this.ownsLidClosed = !restored;
    this.current = restored ? OFF : { active: false, lidClosed: true };
    this.onDrop(this.current);
  }
}
