import type { PanApi } from "../types.ts";

export interface Mention {
  prefix: string;
  start: number;
  end: number;
}

export function mentionAt(text: string, cursor: number): Mention | null {
  const match = /(?:^|\s)@(?<prefix>[^\s@]*)$/u.exec(text.slice(0, cursor));
  const prefix = match?.groups?.["prefix"];
  if (prefix === undefined) {
    return null;
  }
  return { prefix, start: cursor - prefix.length - 1, end: cursor };
}

function score(path: string, prefix: string) {
  if (path.startsWith(prefix)) {
    return 0;
  }
  if (path.slice(path.lastIndexOf("/") + 1).startsWith(prefix)) {
    return 1;
  }
  if (path.includes(prefix)) {
    return 2;
  }
  let offset = 0;
  for (const letter of prefix) {
    offset = path.indexOf(letter, offset) + 1;
    if (!offset) {
      return Infinity;
    }
  }
  return 3;
}

export function fileMatches(paths: string[], prefix: string) {
  const query = prefix.toLowerCase();
  return paths
    .map((path) => ({ path, rank: score(path.toLowerCase(), query) }))
    .filter(({ rank }) => rank < Infinity)
    .toSorted((a, b) => a.rank - b.rank)
    .slice(0, 12)
    .map(({ path }) => path);
}

export function applyMention(text: string, mention: Pick<Mention, "start" | "end">, path: string) {
  const before = `${text.slice(0, mention.start)}@${path} `;
  return { text: before + text.slice(mention.end).replace(/^ /u, ""), cursor: before.length };
}

interface Listing {
  until: number;
  files: Promise<string[]>;
}

export class MentionFiles {
  private readonly folders = new Map<string, Listing>();

  async load(api: Pick<PanApi, "listFiles">, cwd: string) {
    const now = Date.now();
    for (const [key, entry] of this.folders) {
      if (entry.until <= now) {
        this.folders.delete(key);
      }
    }
    let listing = this.folders.get(cwd);
    if (!listing) {
      listing = { until: now + 10_000, files: api.listFiles(cwd) };
      this.folders.set(cwd, listing);
    }
    return this.settle(cwd, listing);
  }

  /** A failed listing completes nothing and is forgotten, so the next completion asks again. */
  private async settle(cwd: string, listing: Listing) {
    try {
      return await listing.files;
    } catch {
      if (this.folders.get(cwd) === listing) {
        this.folders.delete(cwd);
      }
      return [];
    }
  }
}
