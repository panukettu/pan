export interface DraftAttachment {
  kind: "image" | "file";
  path: string;
  name: string;
  preview?: string;
}

export interface SavedDraft {
  text: string;
  attachments: DraftAttachment[];
}

export interface DraftSize {
  key: string;
  size: number;
}

export interface DraftLimits {
  drafts: number;
  chars: number;
}

export const DRAFT_LIMITS: DraftLimits = { drafts: 50, chars: 512 * 1024 };
export const EMPTY_DRAFT: SavedDraft = { text: "", attachments: [] };
const LABEL = { image: "Image", file: "File" };
const HEADER = /\[(?<label>Image|File) #(?<index>\d+): /gu;

export function formatMarker(kind: DraftAttachment["kind"], index: number, name: string) {
  return `[${LABEL[kind]} #${index}: ${name}]`;
}

function numbers(text: string, kind: DraftAttachment["kind"]) {
  const values = [...text.matchAll(HEADER)]
    .filter((match) => match.groups?.["label"] === LABEL[kind])
    .map((match) => Number(match.groups?.["index"]));
  return [...new Set(values)].toSorted((a, b) => a - b);
}

/** Match against the previous draft so deleting #1 never reassigns #2 to a namesake. */
function markers({ text, attachments }: SavedDraft) {
  if (!attachments.length) {
    return [];
  }
  const slots = { image: numbers(text, "image"), file: numbers(text, "file") };
  return attachments.flatMap((attachment) => {
    const { kind, name } = attachment;
    const available = slots[kind];
    const at = available.findIndex((n) => text.includes(formatMarker(kind, n, name)));
    if (at === -1) {
      return [];
    }
    const [index] = available.splice(at, 1);
    return index === undefined ? [] : [{ attachment, marker: formatMarker(kind, index, name) }];
  });
}

export function attachmentRanges(draft: SavedDraft) {
  const attached = markers(draft);
  if (!attached.length) {
    return [];
  }
  const ranges = [];
  let end = 0;
  for (const { index: start } of draft.text.matchAll(HEADER)) {
    const item = attached.find(({ marker }) => draft.text.startsWith(marker, start));
    if (item && start >= end) {
      end = start + item.marker.length;
      ranges.push({ start, end, kind: item.attachment.kind });
    }
  }
  return ranges;
}

export function addAttachment(draft: SavedDraft, attachment: DraftAttachment): SavedDraft {
  if (draft.attachments.some((item) => item.path === attachment.path)) {
    return draft;
  }
  const { kind, name } = attachment;
  const index = (numbers(draft.text, kind).at(-1) ?? 0) + 1;
  const space = draft.text && !/\s$/u.test(draft.text) ? " " : "";
  const text = draft.text + space + formatMarker(kind, index, name);
  return { text, attachments: [...draft.attachments, attachment] };
}

function strip(text: string, marker: string) {
  const trimmed = text.replaceAll(` ${marker} `, " ");
  const start = trimmed.startsWith(`${marker} `) ? marker.length + 1 : 0;
  const end = trimmed.endsWith(` ${marker}`) ? trimmed.length - marker.length - 1 : trimmed.length;
  return trimmed.slice(start, end).replaceAll(marker, "");
}

export function removeAttachment(draft: SavedDraft, item: DraftAttachment): SavedDraft {
  const found = markers(draft).find(({ attachment }) => attachment.path === item.path);
  return {
    text: found ? strip(draft.text, found.marker) : draft.text,
    attachments: draft.attachments.filter((a) => a.path !== item.path),
  };
}

export function syncAttachments(draft: SavedDraft, nextText: string): SavedDraft {
  if (draft.text === nextText) {
    return draft;
  }
  let text = nextText;
  const attachments: DraftAttachment[] = [];
  for (const { marker, attachment } of markers(draft)) {
    if (text.includes(marker)) {
      attachments.push(attachment);
    } else if (draft.text.length === nextText.length + 1 && text.includes(marker.slice(0, -1))) {
      text = strip(text, marker.slice(0, -1));
    }
  }
  return { text, attachments };
}

export function prepareSend(draft: SavedDraft) {
  let { text } = draft;
  const images: string[] = [];
  for (const { marker, attachment } of markers(draft)) {
    if (attachment.kind === "image") {
      images.push(attachment.path);
      text = strip(text, marker);
    } else {
      text = text.replaceAll(marker, () => attachment.path);
    }
  }
  return { text, images };
}

/** Nonempty drafts as they are saved, without previews. */
export function filledDrafts(drafts: Iterable<[string, SavedDraft]>): Record<string, SavedDraft> {
  const filled = [...drafts].filter(([, draft]) => draft.text.trim());
  return Object.fromEntries(
    filled.map(([id, { text, attachments }]) => [
      id,
      { text, attachments: attachments.map(({ kind, name, path }) => ({ kind, name, path })) },
    ]),
  );
}

/** The newest drafts that fit the limits. The sizes and the result run oldest first. */
export function draftsWithinLimits(sizes: DraftSize[], limits: DraftLimits) {
  const kept: string[] = [];
  let remaining = limits.chars;
  for (const { key, size } of sizes.toReversed()) {
    if (size <= remaining && kept.length < limits.drafts) {
      kept.push(key);
      remaining -= size;
    }
  }
  return kept.toReversed();
}

export function savedDrafts(drafts: Record<string, SavedDraft>): Record<string, SavedDraft> {
  const filled = new Map(Object.entries(filledDrafts(Object.entries(drafts))));
  const sizes = [...filled].map(([key, draft]) => ({ key, size: JSON.stringify(draft).length }));
  const kept = new Set(draftsWithinLimits(sizes, DRAFT_LIMITS));
  return Object.fromEntries([...filled].filter(([key]) => kept.has(key)));
}

export function afterSend(current: SavedDraft, sent: SavedDraft): SavedDraft {
  if (current === sent) {
    return EMPTY_DRAFT;
  }
  let draft = current;
  for (const attachment of sent.attachments) {
    draft = removeAttachment(draft, attachment);
  }
  return draft;
}
