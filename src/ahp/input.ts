import { createReadStream } from "node:fs";
import nodePath from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

import type {
  Message,
  ActiveTurn,
  TextRange,
  MessageAttachment,
  ChatInputCompletedAction,
  ChatInputAnswerValue,
  ChatToolCallConfirmedAction,
} from "@microsoft/agent-host-protocol";

import { withFiles } from "../core/prompts.ts";
import { imageType } from "../shared/images.ts";
import type { AnswerRequest, PendingPrompt, Input } from "../types.ts";
import {
  ActionType as A,
  MessageAttachmentKind as Kind,
  ChatInputAnswerValueKind as Value,
  ChatInputResponseKind,
  ResponsePartKind,
} from "./enums.ts";
import { filePath } from "./fs.ts";

interface Attachments {
  temporary: Bun.BunFile[];
  images: string[];
  files: string[];
  text: string[];
}

type Resource = Extract<MessageAttachment, { selection?: unknown }>;

async function sliceLines(lines: AsyncIterable<string>, { start, end }: TextRange) {
  const selected: string[] = [];
  let index = 0;
  for await (const line of lines) {
    if (index >= start.line) {
      const from = index === start.line ? start.character : 0;
      const to = index === end.line ? end.character : undefined;
      selected.push(line.slice(from, to));
    }
    if (index >= end.line) {
      break;
    }
    index += 1;
  }
  return selected.join("\n");
}

async function selectedLines(a: Resource, path: string, range: TextRange) {
  const stream =
    a.type === Kind.Resource
      ? createReadStream(path)
      : Readable.from([Buffer.from(a.data, "base64")]);
  try {
    return await sliceLines(createInterface({ input: stream, crlfDelay: Infinity }), range);
  } finally {
    stream.destroy();
  }
}

function inlineText(a: Resource) {
  const { selection } = a;
  if (selection && "text" in selection && typeof selection.text === "string") {
    return selection.text;
  }
  return "text" in a && typeof a.text === "string" ? a.text : undefined;
}

async function attachResource(parts: Attachments, a: Resource, home: string) {
  const path = a.type === Kind.Resource ? filePath(a.uri) : a.label;
  const text = inlineText(a);
  const range = a.selection?.range;
  if (range) {
    const body = text ?? (await selectedLines(a, path, range));
    const lines = `${range.start.line + 1}-${range.end.line + 1}`;
    parts.text.push(`<file path="${path}" lines="${lines}">\n${body}\n</file>`);
  } else if (text !== undefined) {
    parts.text.push(`<file path="${path}">\n${text}\n</file>`);
  } else if (a.type === Kind.EmbeddedResource) {
    await embedded(parts, a, home);
  } else {
    addFile(parts, path, a.contentType);
  }
}

function addFile(parts: Attachments, path: string, contentType?: string) {
  const paths = imageType(path) || contentType?.startsWith("image/") ? parts.images : parts.files;
  paths.push(path);
}

async function embedded(
  parts: Attachments,
  a: Extract<MessageAttachment, { data: string }>,
  home: string,
) {
  const bytes = Buffer.from(a.data, "base64");
  if (!a.contentType.startsWith("image/")) {
    parts.text.push(bytes.toString("utf8"));
    return;
  }
  const name = `${crypto.randomUUID()}.${a.contentType.slice(6)}`;
  if (!/^[-\w]+\.(?:png|jpeg|jpg|gif|webp)$/u.test(name)) {
    throw new Error("Unsupported image format");
  }
  const path = nodePath.join(home, "attachments", name);
  parts.temporary.push(Bun.file(path));
  await Bun.write(path, bytes, { mode: 0o600 });
  parts.images.push(path);
}

export async function input(
  message: Message,
  home: string,
  temporary: Bun.BunFile[],
): Promise<Input> {
  const parts: Attachments = { text: [message.text], images: [], files: [], temporary };
  for (const a of message.attachments ?? []) {
    if (a.type === Kind.Resource || a.type === Kind.EmbeddedResource) {
      await attachResource(parts, a, home);
    } else if (a.type === Kind.Simple && a.modelRepresentation) {
      parts.text.push(a.modelRepresentation);
    }
  }
  const text = await withFiles(parts.text.join("\n"), parts.files);
  return { text, ...(parts.images.length ? { images: parts.images } : {}) };
}

function synchronizedAnswer(turn: ActiveTurn, id: string) {
  const part = turn.responseParts.find(
    (p) => p.kind === ResponsePartKind.InputRequest && p.request.id === id && !p.response,
  );
  const synced = part?.kind === ResponsePartKind.InputRequest ? part.request.answers : undefined;
  return synced?.[id];
}

function questionAnswer(prompt: PendingPrompt, action: ChatInputCompletedAction, turn: ActiveTurn) {
  const value = action.answers?.[prompt.id] ?? synchronizedAnswer(turn, prompt.id);
  if (action.response === ChatInputResponseKind.Accept && value && "value" in value) {
    const selected = answerValue(prompt, value.value);
    if (selected) {
      return selected;
    }
  }
  const cancel = prompt.options.find(
    (o) => o.kind === "deny" || o.id === "cancel" || o.id === "deny",
  );
  return cancel ? { optionId: cancel.id } : undefined;
}

function answerValue(prompt: PendingPrompt, value: ChatInputAnswerValue) {
  if (value.kind === Value.Selected) {
    const text = value.freeformValues?.[0];
    if (text) {
      return { optionId: "text", text };
    }
    if (prompt.options.some((o) => o.id === value.value)) {
      return { optionId: value.value };
    }
  }
  if (value.kind === Value.Text && value.value) {
    return { optionId: "text", text: value.value };
  }
  if (!value.value) {
    return undefined;
  }
  throw new Error("Invalid answer");
}

function permissionAnswer(prompt: PendingPrompt, approved: boolean) {
  const kind = approved ? "allow" : "deny";
  const option = prompt.options.find((o) => o.kind === kind);
  if (!option) {
    throw new Error("No matching permission option");
  }
  return { optionId: option.id };
}

export function answer(
  prompt: PendingPrompt | undefined,
  action: ChatToolCallConfirmedAction | ChatInputCompletedAction,
  turn: ActiveTurn,
): AnswerRequest | undefined {
  if (!prompt) {
    throw new Error("No pending prompt");
  }
  const base = { sessionId: prompt.sessionId, promptId: prompt.id };
  if (action.type === A.ChatToolCallConfirmed && prompt.kind === "permission") {
    return { ...base, ...permissionAnswer(prompt, action.approved) };
  }
  if (action.type === A.ChatInputCompleted && prompt.kind === "question") {
    const selected = questionAnswer(prompt, action, turn);
    return selected && { ...base, ...selected };
  }
  throw new Error("Prompt type mismatch");
}
