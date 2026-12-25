import type { ProviderId, ProviderStatus } from "../src/client/client.ts";
import { errorText } from "../src/shared/errors.ts";
import { versionChange } from "../src/shared/providers.ts";
import type { DesktopApi } from "./bridge.ts";

type Api = Pick<DesktopApi, "providerStatus" | "updateProvider">;

export interface ProviderView {
  statuses: ProviderStatus[] | null;
  /** the read or update running now; one at a time */
  action: "load" | ProviderId | null;
  loadError: string;
  /** the last update's outcome, kept until the next update */
  result: { provider: ProviderId; text: string; failed: boolean } | null;
}

/** A workspace's provider statuses and updates, which outlive the settings panel showing them. */
export class ProviderUpdates {
  private view: ProviderView = { statuses: null, action: null, loadError: "", result: null };
  private readonly listeners = new Set<() => void>();
  private readonly api: Api;
  private readonly connected: () => boolean;
  private reads = 0;
  private updating: Promise<void> | undefined;

  constructor(api: Api, connected: () => boolean = () => true) {
    this.api = api;
    this.connected = connected;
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

  /** Waits for a running update; the latest read wins. */
  read = async () => {
    this.reads += 1;
    const seq = this.reads;
    await this.updating;
    if (seq !== this.reads || !this.connected()) {
      return;
    }
    this.patch({ action: "load" });
    let changes: Partial<ProviderView>;
    try {
      changes = { statuses: await this.api.providerStatus(), loadError: "" };
    } catch (error) {
      changes = { loadError: errorText(error) };
    }
    if (seq === this.reads) {
      this.patch({ ...changes, action: null });
    }
  };

  update = async (status: ProviderStatus) => {
    if (this.view.action === null) {
      this.updating = this.run(status);
      await this.updating;
    }
  };

  private async run({ provider, version }: ProviderStatus) {
    this.patch({ action: provider, result: null });
    try {
      const next = await this.api.updateProvider(provider);
      const statuses = this.view.statuses?.map((s) => (s.provider === provider ? next : s)) ?? null;
      const text = versionChange(version, next.version);
      this.patch({ statuses, result: { provider, text, failed: false } });
    } catch (error) {
      this.patch({ result: { provider, text: errorText(error), failed: true } });
    }
    this.patch({ action: null });
  }
}
