import { imageType } from "../shared/images.ts";

export interface EncodedImage {
  mediaType: string;
  data: string;
  path: string;
}

export function mediaType(path: string) {
  const type = imageType(path);
  if (!type) {
    throw new Error(`unsupported image type: ${path}`);
  }
  return type;
}

export async function encodeImage(path: string): Promise<EncodedImage> {
  const bytes = await Bun.file(path).bytes();
  return { mediaType: mediaType(path), data: bytes.toBase64(), path };
}
