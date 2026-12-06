import nodePath from "node:path";

const MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export interface EncodedImage {
  mediaType: string;
  data: string;
  path: string;
}

export function mediaType(path: string) {
  const type = MEDIA_TYPES[nodePath.extname(path).toLowerCase()];
  if (!type) {
    throw new Error(`unsupported image type: ${path}`);
  }
  return type;
}

export async function encodeImage(path: string): Promise<EncodedImage> {
  const bytes = await Bun.file(path).bytes();
  return { mediaType: mediaType(path), data: bytes.toBase64(), path };
}
