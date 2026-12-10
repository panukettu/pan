import { mkdir, stat } from "node:fs/promises";
import nodePath from "node:path";

import { twoDigits } from "../shared/format.ts";
import { wire } from "../shared/wire.ts";
import type { ImgConfig, ImgRequest, ImgResult } from "../types.ts";

interface ImagePart {
  image_url?: { url?: string };
}

interface Completion {
  choices?: { message?: { images?: ImagePart[]; content?: string } }[];
}

export interface AgyImageTarget {
  target: string;
  dir: string;
  prompt: string;
  model: string;
  startedAt?: number;
}

const DATA_URL = /^data:image\/(?<ext>[a-z0-9+]+);base64,(?<data>.+)$/su;
const IMAGE_PATH =
  /(?:^|[\s"'`<>()[\]])(?<scheme>file:\/\/)?(?<file>\/[^\n\r"'`<>()[\]]+?\.(?:png|jpe?g|webp|svg))(?=$|[\s"'`<>()[\],;:.])/giu;
const SLUG_MAX = 48;
const MTIME_SLACK_MS = 50;
export const IMG_TIMEOUT_MS = 180_000;

function slug(text: string) {
  return text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "")
    .slice(0, SLUG_MAX);
}

function stamp(date = new Date()) {
  return `${date.getFullYear()}${twoDigits(date.getMonth() + 1)}${twoDigits(date.getDate())}-${twoDigits(date.getHours())}${twoDigits(date.getMinutes())}${twoDigits(date.getSeconds())}`;
}

export function imageFileName(model: string, prompt: string, ext: string) {
  const name = model.split("/").at(-1) ?? model;
  const suffix = crypto.randomUUID().slice(0, 6);
  const base = [stamp(), slug(prompt), slug(name), suffix].filter(Boolean).join("-");
  return `${base}.${ext}`;
}

export function agyImagePrompt(prompt: string, target: string, aspectRatio?: string) {
  return [
    "Generate one image now using the `image-generator` subagent (Nano Banana). Do not write a plan or ask clarifying questions.",
    `Brief: ${prompt}`,
    ...(aspectRatio ? [`Aspect ratio: ${aspectRatio}`] : []),
    `When \`image-generator\` finishes, copy the saved image file to \`${target}\` (keeping its own extension if not PNG) and reply with only the final file path.`,
  ].join("\n");
}

function normalizedExt(filePath: string) {
  const ext = nodePath.extname(filePath).slice(1).toLowerCase();
  return ext === "jpeg" ? "jpg" : ext || "png";
}

function insideDir(filePath: string, dir: string) {
  const rel = nodePath.relative(nodePath.resolve(dir), nodePath.resolve(filePath));
  return Boolean(rel) && !rel.startsWith("..") && !nodePath.isAbsolute(rel);
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function splitSlashCandidates(file: string) {
  const out: string[] = [];
  for (let at = file.length; at > 0;) {
    const slash = file.lastIndexOf(" /", at - 1);
    if (slash === -1) {
      break;
    }
    out.push(file.slice(slash + 1));
    at = slash;
  }
  out.push(file);
  return out;
}

function pathVariants(file: string, isFileUrl: boolean) {
  const candidates = splitSlashCandidates(file);
  return candidates.flatMap((c) => {
    const decoded = isFileUrl || c.includes("%") ? safeDecode(c) : c;
    return decoded === c ? [c] : [decoded, c];
  });
}

function candidatePaths(texts: string[]) {
  return texts.flatMap((text) =>
    [...text.matchAll(IMAGE_PATH)].toReversed().flatMap((m) => {
      const file = m.groups?.["file"] ?? "";
      return file ? pathVariants(file, Boolean(m.groups?.["scheme"])) : [];
    }),
  );
}

async function isFreshImage(file: string, startedAt?: number) {
  try {
    const info = await stat(file);
    if (!info.isFile()) {
      return false;
    }
    return startedAt === undefined || info.mtimeMs >= startedAt - MTIME_SLACK_MS;
  } catch {
    return false;
  }
}

async function findExistingImage(texts: string[], startedAt?: number) {
  for (const file of candidatePaths(texts)) {
    if (await isFreshImage(file, startedAt)) {
      return file;
    }
  }
  return null;
}

/** Resolves the image an agy session produced: at `target`, inside `dir`, or copied into `dir` from its output. */
export async function collectAgyImage(texts: string[], spec: AgyImageTarget): Promise<ImgResult> {
  if (await isFreshImage(spec.target, spec.startedAt)) {
    return { model: spec.model, path: spec.target, error: null };
  }
  const found = await findExistingImage(texts, spec.startedAt);
  if (!found) {
    return { model: spec.model, path: null, error: texts[0] || "agy returned no image" };
  }
  if (insideDir(found, spec.dir)) {
    return { model: spec.model, path: found, error: null };
  }
  const dest = nodePath.join(
    spec.dir,
    imageFileName(spec.model, spec.prompt, normalizedExt(found)),
  );
  await Bun.write(dest, Bun.file(found));
  return { model: spec.model, path: dest, error: null };
}

async function generate(model: string, req: ImgRequest, key: string): Promise<Completion> {
  const aspect = req.aspectRatio;
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: req.prompt }],
      modalities: ["image", "text"],
      ...(aspect ? { image_config: { aspect_ratio: aspect } } : {}),
    }),
    signal: AbortSignal.timeout(IMG_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  return wire<Completion>(await response.json());
}

interface Decoded {
  ext: string;
  data: string;
}

type ChoiceMessage = NonNullable<NonNullable<Completion["choices"]>[number]["message"]>;

function messageOf(completion: Completion): ChoiceMessage {
  const [choice] = completion.choices ?? [];
  return choice?.message ?? {};
}

function imageUrl(message: ChoiceMessage) {
  const [image] = message.images ?? [];
  return image?.image_url?.url ?? "";
}

function decodeImage(completion: Completion): Decoded {
  const message = messageOf(completion);
  const match = DATA_URL.exec(imageUrl(message))?.groups;
  const data = match?.["data"];
  if (!data) {
    throw new Error(message.content || "the model returned no image");
  }
  const ext = match["ext"] ?? "png";
  return { ext: ext === "jpeg" ? "jpg" : ext, data };
}

async function one(model: string, req: ImgRequest, dir: string, key: string): Promise<ImgResult> {
  try {
    const image = decodeImage(await generate(model, req, key));
    const path = nodePath.join(dir, imageFileName(model, req.prompt, image.ext));
    await Bun.write(path, Buffer.from(image.data, "base64"));
    return { model, path, error: null };
  } catch (error) {
    return { model, path: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Generate one image per model through OpenRouter's image-output chat models. */
export async function generateImages(config: ImgConfig, req: ImgRequest): Promise<ImgResult[]> {
  const key = process.env["OPENROUTER_API_KEY"];
  if (!key) {
    throw new Error("img needs OPENROUTER_API_KEY");
  }
  const dir = req.dir ?? config.dir;
  await mkdir(dir, { recursive: true });
  const models = req.models?.length ? req.models : [config.model];
  const withAspect = {
    ...req,
    ...((req.aspectRatio ?? config.aspectRatio)
      ? { aspectRatio: req.aspectRatio ?? config.aspectRatio }
      : {}),
  };
  return Promise.all(models.map(async (model) => one(model, withAspect, dir, key)));
}
