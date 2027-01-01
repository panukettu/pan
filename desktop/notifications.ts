import type { NotificationOptions } from "electrobun/main";

import { isProvider } from "../src/shared/modes.ts";
import type { PullRequestAlert } from "../src/types.ts";
import { samePrompt, type NotificationTarget, type PromptTarget, type Waiting } from "./bridge.ts";

interface Native {
  setBadge: (label: string) => boolean;
  showNotification: (options: NotificationOptions) => string;
  open: (target: NotificationTarget) => void;
}

interface PendingAlert {
  target: PromptTarget;
  notification?: string;
}

function subtitle(sessionId: string) {
  const [provider, nativeId] = sessionId.split(":");
  if (!provider || !isProvider(provider) || !nativeId || !/^[\w-]+$/u.test(nativeId)) {
    return "";
  }
  return `${provider} · ${nativeId.slice(0, 6)}`;
}

export class Notifications {
  private readonly native: Native;
  private pending: PendingAlert[] = [];
  private connected = false;
  private readonly activity = new Map<string, PullRequestAlert>();
  private readonly body: string;

  constructor(native: Native, remote: string) {
    this.native = native;
    this.body = remote ? `a session on ${remote} needs you` : "a session needs you";
  }

  sync = (state: Waiting | null) => {
    const count = state?.prompts.length ?? 0;
    this.native.setBadge(count ? String(count) : "");
    if (!state) {
      this.connected = false;
      return;
    }
    const notify = this.connected && state.notify;
    this.connected = true;
    this.pending = state.prompts.map((target) => {
      const match = this.pending.find((entry) => samePrompt(entry.target, target));
      if (match || !notify) {
        return match ?? { target };
      }
      const notification = this.native.showNotification({
        title: "pan",
        subtitle: subtitle(target.sessionId),
        body: this.body,
        showWhenFocused: false,
      });
      return { target, notification };
    });
  };

  pulls = (alerts: PullRequestAlert[]) => {
    if (!this.connected) {
      return;
    }
    for (const alert of alerts) {
      const id = this.native.showNotification({
        title: "pan",
        body: alert.text,
        showWhenFocused: false,
      });
      this.activity.set(id, alert);
    }
  };

  click(id: string) {
    const alert = this.activity.get(id);
    if (this.connected && alert) {
      this.activity.delete(id);
      this.native.open(alert);
      return;
    }
    const entry = this.pending.find((request) => request.notification === id);
    if (this.connected && entry) {
      this.native.open(entry.target);
    }
  }
}
