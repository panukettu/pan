import { mkdir } from "node:fs/promises";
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

const DATA_URL = /^data:image\/(?<ext>[a-z0-9+]+);base64,(?<data>.+)$/su;
const SLUG_MAX = 48;
const TIMEOUT_MS = 180_000;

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
    signal: AbortSignal.timeout(TIMEOUT_MS),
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

function fileName(model: string, prompt: string, ext: string) {
  const name = model.split("/").at(-1) ?? model;
  return `${stamp()}-${slug(prompt)}-${slug(name)}.${ext}`;
}

async function one(model: string, req: ImgRequest, dir: string, key: string): Promise<ImgResult> {
  try {
    const image = decodeImage(await generate(model, req, key));
    const path = nodePath.join(dir, fileName(model, req.prompt, image.ext));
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
