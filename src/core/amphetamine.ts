import type { AmphetamineState } from "../types.ts";

export interface AwakeProcess {
  kill: () => void;
  exited: Promise<number>;
}

export interface AwakeOps {
  platform: NodeJS.Platform;
  /** Runs `sudo -n /usr/bin/pmset -a disablesleep 1`; true when passwordless sudoers is configured. */
  enableLidClosed: () => Promise<boolean>;
  /** Restores `pmset -a disablesleep 0`; idempotent fallback if the child never ran cleanup. */
  disableLidClosed: () => Promise<void>;
  /** Spawns a keep-awake child tied to `pid`; when `lidClosed`, restores `disablesleep 0` on exit/SIGTERM. */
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
  "trap cleanup TERM INT",
  '/usr/bin/caffeinate -dimsu -w "$1" &',
  "pid=$!",
  'wait "$pid"',
  "/usr/bin/sudo -n /usr/bin/pmset -a disablesleep 0 >/dev/null 2>&1",
].join("\n");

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
    enableLidClosed: async () => runPmset("1"),
    disableLidClosed: async () => {
      await runPmset("0");
    },
    spawn: spawnKeepAwake,
  };
}

/** Keeps macOS awake via `caffeinate -dimsu` and, when sudoers allows, `pmset -a disablesleep 1`. */
export class Amphetamine {
  private readonly ops: AwakeOps;
  private readonly onDrop: (state: AmphetamineState) => void;
  private current: AmphetamineState = OFF;
  private proc: AwakeProcess | null = null;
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
    const lidClosed = await this.ops.enableLidClosed();
    const proc = await this.spawnOrRestore(lidClosed);
    this.proc = proc;
    this.current = { active: true, lidClosed };
    void this.watchExit(proc);
    return { state: this.current, changed: true };
  }

  private async spawnOrRestore(lidClosed: boolean) {
    try {
      return this.ops.spawn(lidClosed, process.pid);
    } catch (error) {
      if (lidClosed) {
        await this.ops.disableLidClosed();
      }
      throw error;
    }
  }

  private async disableNow(): Promise<AmphetamineTransition> {
    const { proc } = this;
    const wasActive = this.current.active;
    const wasLidClosed = this.current.lidClosed;
    this.proc = null;
    this.current = OFF;
    if (proc) {
      proc.kill();
      await proc.exited;
    }
    if (wasLidClosed) {
      await this.ops.disableLidClosed();
    }
    return { state: OFF, changed: wasActive };
  }

  private async watchExit(proc: AwakeProcess) {
    await proc.exited;
    if (this.proc !== proc) {
      return;
    }
    const wasLidClosed = this.current.lidClosed;
    this.proc = null;
    this.current = OFF;
    if (wasLidClosed) {
      await this.ops.disableLidClosed();
    }
    this.onDrop(OFF);
  }
}
