import {
  sessionReducer,
  type SessionState,
  type SessionSummary,
  type SessionAction,
  type CreateSessionParams,
  type ActionOrigin,
  type ChatSummary,
  type SessionStatus as Status,
} from "@microsoft/agent-host-protocol";

import type {
  PanEvent,
  PendingPrompt,
  PromptOutcome,
  SessionInfo,
  SessionDetail,
  Config,
} from "../types.ts";
import { COORDINATOR, defaultPermissions, sessionConfig, sessionMode } from "./agents.ts";
import { ROOT, type Channels } from "./channels.ts";
import { Chat, timestamp } from "./chat.ts";
import { ClientTools } from "./client-tools.ts";
import {
  ActionType as A,
  SessionStatus as S,
  SessionLifecycle,
  ChatInteractivity,
} from "./enums.ts";

function activity(info: SessionInfo) {
  switch (info.state) {
    case "running":
    case "starting": {
      return S.InProgress;
    }
    case "waiting": {
      return S.InputNeeded;
    }
    case "error": {
      return S.Error;
    }
    default: {
      return S.Idle;
    }
  }
}

function status(info: SessionInfo, previous: Status): Status {
  // oxlint-disable-next-line no-bitwise, typescript/no-unsafe-enum-assignment -- AHP combines independent read/archive flags with activity.
  return activity(info) | (previous & S.IsRead) | (info.archived ? S.IsArchived : 0);
}

const detachedChanges = [
  "updatedAt",
  "lastMessage",
  "title",
  "name",
  "archived",
  "permissions",
  "model",
  "effort",
  "attached",
] as const;

function hasFlag(value: Status, flag: Status) {
  // oxlint-disable-next-line no-bitwise -- SessionStatus is a bitmask.
  return Boolean(value & flag);
}

function title(info: SessionInfo) {
  return info.name || info.title || info.lastMessage || info.profile;
}

function chatSummary(resource: string, modifiedAt: string): ChatSummary {
  return { resource, title: "New chat", status: S.Idle, modifiedAt };
}

type SessionParams = CreateSessionParams & { workingDirectories: string[] };

function initialState(params: SessionParams, chat: ChatSummary, config: Config): SessionState {
  const { provider = COORDINATOR, activeClient, workingDirectories } = params;
  return {
    provider,
    title: "New session",
    status: S.Idle,
    lifecycle: SessionLifecycle.Ready,
    workingDirectories,
    activeClients: activeClient ? [activeClient] : [],
    chats: [chat],
    defaultChat: chat.resource,
    config: sessionConfig(provider, defaultPermissions(config, provider), params.config),
  };
}

export class Session {
  readonly resource: string;
  readonly prompts = new Map<string, PendingPrompt>();
  readonly channels: Channels;
  readonly createdAt: string;
  modifiedAt: string;
  state: SessionState;
  readonly current: Chat;
  readonly clientTools: ClientTools;
  info?: SessionInfo;
  hydrated: boolean;
  private running = false;
  private deferred: PanEvent[] | undefined;

  constructor(channels: Channels, config: Config, params: SessionParams, info?: SessionInfo) {
    this.channels = channels;
    this.resource = params.channel;
    this.createdAt = timestamp(info?.updatedAt);
    this.modifiedAt = this.createdAt;
    const chat = info
      ? params.channel.replace("ahp-session:", "ahp-chat:")
      : `ahp-chat:/${crypto.randomUUID()}`;
    const summary = chatSummary(chat, this.createdAt);
    this.clientTools = new ClientTools(this, params.activeClient);
    this.current = new Chat(summary, channels, this.clientTools);
    this.state = initialState(params, summary, config);
    this.hydrated = !info;
    if (info) {
      this.restore(info, config);
    }
  }

  private restore(info: SessionInfo, config: Config) {
    this.info = info;
    this.running = info.state === "running" || info.state === "waiting";
    const { provider } = this.state;
    const mode = info.attached && !info.permissions ? { mode: "plan" } : undefined;
    this.state = {
      ...this.state,
      title: title(info),
      status: status(info, S.Idle),
      config: sessionConfig(
        provider,
        info.permissions ?? defaultPermissions(config, provider),
        mode,
      ),
    };
    this.current.state = {
      ...this.current.state,
      title: this.state.title,
      status: this.state.status,
      ...(info.transcriptOnly ? { interactivity: ChatInteractivity.ReadOnly } : {}),
    };
    const { turns: _, ...summary } = this.current.state;
    this.state.chats = [summary];
  }

  hydrate(detail: SessionDetail) {
    if (this.hydrated) {
      return;
    }
    this.state.inputNeeded = this.current.hydrate(detail);
    this.hydrated = true;
    this.prompts.clear();
    for (const prompt of detail.prompts) {
      this.prompts.set(prompt.id, prompt);
    }
  }

  summary(): SessionSummary {
    const {
      provider,
      title: label,
      status: flags,
      workingDirectories,
      chats,
      defaultChat,
    } = this.state;
    return {
      resource: this.resource,
      createdAt: this.createdAt,
      modifiedAt: this.modifiedAt,
      provider,
      title: label,
      status: flags,
      chats,
      ...(this.info?.transcriptOnly ? { interactivity: ChatInteractivity.ReadOnly } : {}),
      ...(defaultChat ? { defaultChat } : {}),
      ...(workingDirectories ? { workingDirectories } : {}),
    };
  }

  added() {
    this.channels.notify({
      jsonrpc: "2.0",
      method: "root/sessionAdded",
      params: { channel: ROOT, summary: this.summary() },
    });
  }

  changed() {
    const { resource, provider: _provider, createdAt: _created, ...changes } = this.summary();
    this.channels.notify({
      jsonrpc: "2.0",
      method: "root/sessionSummaryChanged",
      params: { channel: ROOT, session: resource, changes },
    });
  }

  apply(action: SessionAction, origin?: ActionOrigin) {
    this.state = sessionReducer(this.state, action);
    this.channels.publish(this.resource, action, origin);
    if (action.type === A.SessionActiveClientSet) {
      this.clientTools.set(action.activeClient);
    } else if (action.type === A.SessionActiveClientRemoved) {
      this.clientTools.disconnect(action.clientId);
    }
  }

  refresh(info: SessionInfo) {
    if (!this.info?.attached && detachedChanges.some((key) => this.info?.[key] !== info[key])) {
      this.update(info);
    }
  }

  private update(info: SessionInfo) {
    const previous = this.info;
    if (!info.attached && previous && detachedChanges.some((key) => previous[key] !== info[key])) {
      this.hydrated = false;
      if (previous.lastMessage !== info.lastMessage || previous.updatedAt !== info.updatedAt) {
        this.unread();
      }
    }
    this.syncPermissions(info);
    this.info = info;
    this.modifiedAt = timestamp(info.updatedAt);
    this.endIfIdle(info);
    this.updateMetadata(info);
    this.syncChat();
  }

  syncChat() {
    const { resource: chat, status: flags } = this.current.state;
    const changes = { status: flags, modifiedAt: this.modifiedAt, title: this.state.title };
    this.apply({ type: A.SessionChatUpdated, chat, changes });
    this.changed();
  }

  unread() {
    const chatRead = hasFlag(this.current.state.status, S.IsRead);
    const sessionRead = hasFlag(this.state.status, S.IsRead);
    if (!chatRead && !sessionRead) {
      return;
    }
    if (chatRead) {
      this.current.apply({ type: A.ChatIsReadChanged, isRead: false });
    }
    if (sessionRead) {
      this.apply({ type: A.SessionIsReadChanged, isRead: false });
    }
    this.syncChat();
  }

  private updateMetadata(info: SessionInfo) {
    const next = title(info);
    if (this.state.title !== next) {
      this.apply({ type: A.SessionTitleChanged, title: next });
    }
    if (hasFlag(this.current.state.status, S.IsArchived) !== info.archived) {
      this.current.apply({ type: A.ChatIsArchivedChanged, isArchived: info.archived });
    }
    if (hasFlag(this.state.status, S.IsArchived) !== info.archived) {
      this.apply({ type: A.SessionIsArchivedChanged, isArchived: info.archived });
    }
    this.current.state = { ...this.current.state, title: next, modifiedAt: this.modifiedAt };
    this.state.status = status(info, this.state.status);
  }

  private syncPermissions({ permissions }: SessionInfo) {
    const previous = this.info?.permissions;
    if (!permissions || previous === permissions) {
      return;
    }
    const mode = sessionMode(permissions);
    const sameMode = previous && sessionMode(previous) === mode;
    if (sameMode || this.state.config?.values["mode"] !== mode) {
      this.apply({ type: A.SessionConfigChanged, config: { mode } });
    }
  }

  private endIfIdle(info: SessionInfo) {
    if (info.state === "running" || info.state === "waiting") {
      this.running = true;
    } else if (this.running && info.state !== "starting") {
      this.current.finish(info.state === "error" ? "Session failed" : null, info.updatedAt);
      this.running = false;
    }
  }

  private ask(prompt: PendingPrompt) {
    this.prompts.set(prompt.id, prompt);
    this.apply({ type: A.SessionInputNeededSet, request: this.current.prompt(prompt) });
  }

  private resolve(id: string, outcome?: PromptOutcome) {
    this.prompts.delete(id);
    this.current.resolved(id, outcome);
    this.apply({ type: A.SessionInputNeededRemoved, id });
  }

  async respond(execute: () => Promise<void>, echo: () => void) {
    if (this.deferred) {
      throw new Error("Response already in progress");
    }
    const events: PanEvent[] = [];
    this.deferred = events;
    try {
      await execute();
      echo();
    } finally {
      this.deferred = undefined;
      for (const event of events) {
        this.project(event);
      }
    }
  }

  project(event: PanEvent) {
    if (this.deferred) {
      this.deferred.push(event);
      return;
    }
    if (
      event.type === "item" ||
      event.type === "delta" ||
      event.type === "prompt" ||
      event.type === "turn"
    ) {
      this.unread();
    }
    this.receive(event);
  }

  private receive(event: PanEvent) {
    switch (event.type) {
      case "session": {
        return this.update(event.session);
      }
      case "item": {
        return this.current.item(event.item);
      }
      case "delta": {
        return this.current.delta(event.itemId, event.text);
      }
      case "prompt": {
        return this.ask(event.prompt);
      }
      case "prompt_resolved": {
        return this.resolve(event.promptId, event.outcome);
      }
      case "turn": {
        if (event.phase === "ended") {
          this.current.finish(event.error);
        }
        break;
      }
      default: {
        break;
      }
    }
  }
}
