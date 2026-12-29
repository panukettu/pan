import { stripBridgeNote } from "./bridge.ts";

const MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** The media type of an image the providers take, by its extension; undefined for anything else. */
export function imageType(path: string): string | undefined {
  return MEDIA_TYPES[path.slice(path.lastIndexOf(".")).toLowerCase()];
}

/** A user message as shown: without its hidden note, then a line per image. An image is a path, or "" when unknown. */
export function shownMessage(text: string, images: string[]) {
  const notes = images.map((path) => (path ? `[image: ${path.split("/").at(-1)}]` : "[image]"));
  return [stripBridgeNote(text).trim(), notes.join("\n")].filter(Boolean).join("\n\n");
}
