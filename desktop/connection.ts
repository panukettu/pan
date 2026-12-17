import {
  connect,
  type EndpointResolver,
  PermanentConnectError,
  DeliveryUnknownError,
  type AskRequest,
  type Listener,
  type PanClient,
  type PanEvent,
  type ShellRequest,
} from "../src/client/client.ts";
import { VERSION } from "../src/shared/version.ts";

export async function connectLocal(endpoint: EndpointResolver) {
  return connect(endpoint, {
    verify: async (api) => {
      const version = await api.version();
      if (version !== VERSION) {
        throw new PermanentConnectError(
          `pan host is running ${version}, desktop is ${VERSION} · update both and restart the host`,
        );
      }
    },
  });
}

const QUIT_TIMEOUT = 2000;

export class DesktopConnection {
  private readonly dial: () => Promise<PanClient>;
  private readonly notify: Listener;
  private client?: PanClient;
  private opening?: Promise<PanClient>;
  private reconnecting = false;
  private state: "running" | "draining" | "closed" = "running";
  private readonly pending = new Set<Promise<unknown>>();
  private readonly temporary = new Set<string>();
  private readonly shells = new Set<string>();

  constructor(dial: () => Promise<PanClient>, notify: Listener) {
    this.dial = dial;
    this.notify = notify;
  }

  private checkRunning() {
    if (this.state !== "running") {
      throw new Error("pan is quitting");
    }
  }

  current = () => {
    this.checkRunning();
    if (!this.client || this.opening) {
      throw new Error("pan is offline");
    }
    return this.client;
  };

  connect = async () => {
    this.checkRunning();
    if (this.pending.size) {
      return this.current().profiles();
    }
    this.opening ??= this.open();
    const client = await this.opening;
    return client.profiles();
  };

  private async open() {
    try {
      const client = await this.dial();
      if (this.state !== "running") {
        client.close();
        throw new Error("pan is quitting");
      }
      this.client?.close();
      this.client = client;
      client.subscribe(this.receive);
      return client;
    } finally {
      this.opening = undefined;
    }
  }

  private readonly receive = (event: PanEvent) => {
    if (event.type === "connection") {
      this.reconnecting = event.state === "reconnecting";
    }
    if (this.state === "running") {
      this.notify(event);
    }
  };

  private async track<T>(operation: Promise<T>) {
    this.pending.add(operation);
    try {
      return await operation;
    } finally {
      this.pending.delete(operation);
    }
  }

  shell = async (request: ShellRequest) => {
    const client = this.current();
    const id = request.id || crypto.randomUUID();
    if (this.shells.has(id)) {
      throw new Error(`shell already running: ${id}`);
    }
    this.shells.add(id);
    try {
      const result = await this.track(client.shell({ ...request, id }));
      this.shells.delete(id);
      return result;
    } catch (error) {
      if (!(error instanceof DeliveryUnknownError)) {
        this.shells.delete(id);
      }
      throw error;
    }
  };

  ask = async (request: AskRequest) => this.track(this.runAsk(request));

  private async runAsk(request: AskRequest) {
    const client = this.current();
    const result = await client.ask({ ...request, discardIfUndelivered: true });
    if (result.id) {
      if (this.state === "running") {
        this.temporary.add(result.id);
      } else {
        await client.discard(result.id);
      }
    }
    return result;
  }

  keep = async (id: string) => this.track(this.settle(id, "keep"));
  discard = async (id: string) => this.track(this.settle(id, "discard"));

  private async settle(id: string, action: "keep" | "discard") {
    const client = this.current();
    if (!this.temporary.delete(id)) {
      throw new Error("answer is no longer available");
    }
    try {
      await client[action](id);
    } catch (error) {
      if (this.state === "running") {
        this.temporary.add(id);
      } else if (
        this.state === "draining" &&
        action === "discard" &&
        !(error instanceof DeliveryUnknownError)
      ) {
        await client.discard(id);
      }
      throw error;
    }
  }

  beforeQuit(quit: () => void) {
    if (this.state !== "running") {
      return this.state === "closed";
    }
    if (!this.client || !(this.pending.size || this.temporary.size || this.shells.size)) {
      this.state = "closed";
      this.client?.close();
      return true;
    }
    this.state = "draining";
    void this.finish(this.client, quit);
    return false;
  }

  private async waitForReconnect(client: PanClient) {
    if (!this.reconnecting) {
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const unsubscribe = client.subscribe((event) => {
        if (event.type === "connection" && event.state !== "reconnecting") {
          unsubscribe();
          resolve(event.state === "open");
        }
      });
    });
  }

  private async cleanup(client: PanClient) {
    if (!(await this.waitForReconnect(client)) || this.state !== "draining") {
      return;
    }
    await Promise.allSettled([
      ...this.pending,
      ...[...this.temporary].map(async (id) => client.discard(id)),
      ...[...this.shells].map(async (id) => client.cancelShell(id)),
    ]);
  }

  private async finish(client: PanClient, quit: () => void) {
    await Promise.race([this.cleanup(client), Bun.sleep(QUIT_TIMEOUT)]);
    this.state = "closed";
    try {
      client.close();
    } finally {
      quit();
    }
  }
}
