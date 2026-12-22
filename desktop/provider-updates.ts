import type { ProviderId, ProviderStatus } from "../src/client/client.ts";
import type { DesktopApi } from "./bridge.ts";

type Api = Pick<DesktopApi, "providerStatus" | "updateProvider">;

export interface UpdateResult {
  provider: ProviderId;
  text: string;
  failed: boolean;
}

export interface ProviderView {
  statuses: ProviderStatus[] | null;
  /** the read or update running now; one at a time */
  action: "load" | ProviderId | null;
  loadError: string;
  /** the last update's outcome, kept until the next update */
  result: UpdateResult | null;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function versionChange(before: string | null, after: string | null) {
  if (!before || !after) {
    return "update finished";
  }
  return before === after ? "version unchanged" : `${before} → ${after}`;
}

function replaced(list: ProviderStatus[] | null, next: ProviderStatus) {
  return list?.map((status) => (status.provider === next.provider ? next : status)) ?? null;
}

/** A workspace's provider statuses and updates, which outlive the settings panel showing them. */
export class ProviderUpdates {
  private view: ProviderView = { statuses: null, action: null, loadError: "", result: null };
  private readonly listeners = new Set<() => void>();
  private readonly api: Api;
  private readonly ready: () => boolean;
  private reads = 0;
  /** a read asked for while an update ran */
  private deferred = false;

  constructor(api: Api, ready: () => boolean) {
    this.api = api;
    this.ready = ready;
  }

  snapshot = () => this.view;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };

  private patch(changes: Partial<ProviderView>) {
    this.view = { ...this.view, ...changes };
    for (const notify of this.listeners) {
      notify();
    }
  }

  private updating() {
    const { action } = this.view;
    return action !== null && action !== "load";
  }

  /** Waits for a running update; supersedes a running read, whose reply is then dropped. */
  read = async () => {
    if (this.updating()) {
      this.deferred = true;
      return;
    }
    this.reads += 1;
    const seq = this.reads;
    this.patch({ action: "load" });
    let changes: Partial<ProviderView>;
    try {
      changes = { statuses: await this.api.providerStatus(), loadError: "" };
    } catch (error) {
      changes = { loadError: message(error) };
    }
    if (seq === this.reads) {
      this.patch({ ...changes, action: null });
    }
  };

  private async readIfReady() {
    if (this.ready()) {
      await this.read();
    }
  }

  update = async ({ provider, version }: ProviderStatus) => {
    if (this.view.action !== null) {
      return;
    }
    this.patch({ action: provider, result: null });
    try {
      const next = await this.api.updateProvider(provider);
      const text = versionChange(version, next.version);
      this.patch({
        statuses: replaced(this.view.statuses, next),
        result: { provider, text, failed: false },
      });
    } catch (error) {
      this.patch({ result: { provider, text: message(error), failed: true } });
    }
    this.patch({ action: null });
    if (this.deferred) {
      this.deferred = false;
      await this.readIfReady();
    }
  };
}
