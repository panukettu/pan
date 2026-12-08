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
