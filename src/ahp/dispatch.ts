import {
  IS_CLIENT_DISPATCHABLE,
  isClientDispatchable,
  type StateAction,
  type SessionAction,
  type ClientChatAction,
  type ClientSessionAction,
  type ActionOrigin,
  type ChatTurnStartedAction,
  type Message,
  type DispatchActionParams,
} from "@microsoft/agent-host-protocol";

import type { OnOpening } from "../core/pan.ts";
import type { Input, SessionInfo, StartRequest } from "../types.ts";
import { COORDINATOR, HOME, defaultPermissions, selection, permissions } from "./agents.ts";
import { ROOT } from "./channels.ts";
import { duration, timestamp, type Chat } from "./chat.ts";
import { ActionType as A } from "./enums.ts";
import { filePath } from "./fs.ts";
import { answer, input } from "./input.ts";
import type { Session } from "./session.ts";
import type { Workspace } from "./workspace.ts";

interface Target {
  ws: Workspace;
  session: Session;
  chat: Chat;
}

function directory({ session, chat }: Target) {
  return filePath(
    chat.state.workingDirectories?.[0] ?? session.state.workingDirectories?.[0] ?? HOME,
  );
}

async function launch(target: Target, message: Message, prompt: Input) {
  const { ws, session } = target;
  const { provider, config } = session.state;
  const mode = config?.values["mode"];
  const fallback = defaultPermissions(ws.pan.config, provider);
  const base = { cwd: directory(target), ...prompt, permissions: permissions(mode, fallback) };
  const settings = selection(message.model);
  const orchestrator = provider === COORDINATOR;
  if (orchestrator && mode === "plan") {
    throw new Error("Panchestrator does not support read-only sessions");
  }
  const profile = orchestrator ? ws.pan.config.panchestrator.profile : ws.profile(provider);
  return ws.bind({ session, cwd: base.cwd, profile, orchestrator }, async (onOpening) => {
    if (orchestrator) {
      return ws.pan.orchestrate({ ...base, ...settings }, onOpening);
    }
    const agents = [{ profile, ...settings }];
    return startProfile(ws, { ...base, agents, readOnly: mode === "plan" }, onOpening);
  });
}

async function startProfile(ws: Workspace, request: StartRequest, onOpening: OnOpening) {
  const {
    sessions: [info],
    errors,
  } = await ws.pan.start(request, onOpening);
  if (!info) {
    throw new Error(errors.join("\n") || "Session failed to start");
  }
  return info;
}

async function send(target: Target, message: Message) {
  const { ws, session } = target;
  const prompt = await input(message, ws.pan.config.home, target.chat.temporary);
  target.chat.expectedEcho = prompt.text;
  const { info } = session;
  if (!info) {
    return launch(target, message, prompt);
  }
  const settings = modelSettings(info, message);
  if (settings.model || settings.effort) {
    await ws.pan.configure({ id: info.id, ...settings });
  }
  await ws.pan.send({ ids: [info.id], ...prompt });
}

function modelSettings(info: SessionInfo, message: Message) {
  const settings = selection(message.model);
  if (!info.attached) {
    return settings;
  }
  const { model, effort } = settings;
  return {
    ...(model && info.model !== model ? { model } : {}),
    ...(effort && info.effort !== effort ? { effort } : {}),
  };
}

function busy(session: Session) {
  const state = session.info?.state;
  return (
    session.current.state.activeTurn ||
    state === "running" ||
    state === "waiting" ||
    state === "starting"
  );
}

async function start(target: Target, action: ChatTurnStartedAction, origin?: ActionOrigin) {
  const { session, chat } = target;
  session.unread();
  chat.apply(action, origin);
  try {
    await send(target, action.message);
  } catch (error) {
    chat.finish(error instanceof Error ? error.message : String(error));
    sendPending(target.ws, session);
  }
}

export function sendPending(ws: Workspace, session: Session) {
  const chat = session.current;
  const next = chat.state.steeringMessage ?? chat.state.queuedMessages?.[0];
  if (!next || busy(session)) {
    return;
  }
  void start(
    { ws, session, chat },
    {
      type: A.ChatTurnStarted,
      turnId: crypto.randomUUID(),
      startedAt: timestamp(),
      queuedMessageId: next.id,
      message: next.message,
    },
  );
}

const localActions = new Set([
  A.ChatPendingMessageRemoved,
  A.ChatQueuedMessagesReordered,
  A.ChatDraftChanged,
  A.ChatInputAnswerChanged,
]);

async function archive(ws: Workspace, id: string | undefined, archived: boolean) {
  if (id) {
    await ws.pan.archive({ ids: [id], archived });
  }
}

async function chatAction(target: Target, action: ClientChatAction, origin: ActionOrigin) {
  const { ws, session, chat } = target;
  if (action.type === A.ChatToolCallComplete || action.type === A.ChatToolCallContentChanged) {
    activeTurn(chat, action);
    return session.clientTools.respond(action, origin);
  }
  if (localActions.has(action.type)) {
    chat.apply(action, origin);
    return;
  }
  await ws.hydrate(session);
  return liveAction(target, action, origin);
}

async function liveAction(target: Target, action: ClientChatAction, origin: ActionOrigin) {
  const { ws, session, chat } = target;
  switch (action.type) {
    case A.ChatTurnStarted: {
      if (busy(session)) {
        throw new Error("Turn in progress");
      }
      return start(target, action, origin);
    }
    case A.ChatIsArchivedChanged: {
      await session.respond(
        async () => archive(ws, session.info?.id, action.isArchived),
        () => chat.apply(action, origin),
      );
      break;
    }
    case A.ChatPendingMessageSet:
    case A.ChatTruncated:
    case A.ChatIsReadChanged: {
      chat.apply(action, origin);
      break;
    }
    default: {
      return respond(target, action, origin);
    }
  }
  session.syncChat();
}

function activeTurn(chat: Chat, action: ClientChatAction) {
  const turn = chat.state.activeTurn;
  if (!turn || ("turnId" in action && action.turnId !== turn.id)) {
    throw new Error("Unknown active turn");
  }
  return turn;
}

async function respond(
  { ws, session, chat }: Target,
  action: ClientChatAction,
  origin: ActionOrigin,
) {
  const turn = activeTurn(chat, action);
  if (!session.info) {
    throw new Error("Unbound session");
  }

  if (action.type === A.ChatTurnCancelled) {
    const { id } = session.info;
    return session.respond(
      async () => ws.pan.interrupt(id),
      () => chat.apply({ ...action, duration: duration(turn) }, origin),
    );
  }
  if (action.type === A.ChatToolCallConfirmed || action.type === A.ChatInputCompleted) {
    const id = action.type === A.ChatInputCompleted ? action.requestId : action.toolCallId;
    const request = answer(session.prompts.get(id), action, turn);
    const sessionId = session.info.id;
    return session.respond(
      async () => (request ? ws.pan.answer(request) : ws.pan.interrupt(sessionId)),
      () => {
        chat.apply(action, origin);
        if (!request) {
          chat.apply({ type: A.ChatTurnCancelled, turnId: turn.id, duration: duration(turn) });
        }
      },
    );
  }
  throw new Error("Unsupported chat action");
}

const modes = new Set<unknown>(["interactive", "plan", "autopilot"]);

async function configure(ws: Workspace, session: Session, mode: unknown) {
  if (mode === undefined) {
    return;
  }
  if (!modes.has(mode)) {
    throw new Error("Unknown mode");
  }
  if (mode === "plan" && (session.info || session.state.provider === COORDINATOR)) {
    throw new Error("Plan mode requires a new read-only profile session");
  }
  if (session.info) {
    const fallback = defaultPermissions(ws.pan.config, session.state.provider);
    const { id, permissions: current } = session.info;
    await ws.pan.configure({ id, permissions: permissions(mode, fallback, current) });
  }
}

async function change(ws: Workspace, session: Session, action: ClientSessionAction) {
  const id = session.info?.id;
  switch (action.type) {
    case A.SessionTitleChanged: {
      if (id) {
        await ws.pan.rename({ id, name: action.title });
      }
      break;
    }
    case A.SessionIsArchivedChanged: {
      await archive(ws, id, action.isArchived);
      break;
    }
    case A.SessionConfigChanged: {
      await configure(ws, session, action.config["mode"]);
      break;
    }
    default: {
      break;
    }
  }
}

function sessionAction(action: StateAction): action is SessionAction {
  return action.type.startsWith("session/");
}

function clientChat(action: StateAction): action is ClientChatAction {
  return action.type.startsWith("chat/") && IS_CLIENT_DISPATCHABLE[action.type];
}

async function apply(
  ws: Workspace,
  { channel, action }: DispatchActionParams,
  origin: ActionOrigin,
) {
  if (channel === ROOT && action.type === A.RootConfigChanged) {
    ws.apply(action, origin);
    return;
  }
  const session = ws.get(channel);
  const chat = session.current;
  if (channel === chat.state.resource && clientChat(action)) {
    await chatAction({ ws, session, chat }, action, origin);
  } else if (
    channel === session.resource &&
    sessionAction(action) &&
    isClientDispatchable(action)
  ) {
    await session.respond(
      async () => change(ws, session, action),
      () => session.apply(action, origin),
    );
    session.changed();
  } else {
    throw new Error("Action not allowed on this channel");
  }
  sendPending(ws, session);
}

export async function dispatch(ws: Workspace, clientId: string, params: DispatchActionParams) {
  const origin = { clientId, clientSeq: params.clientSeq };
  try {
    await apply(ws, params, origin);
  } catch (error) {
    ws.channels.publish(
      params.channel,
      params.action,
      origin,
      error instanceof Error ? error.message : String(error),
    );
  }
}
