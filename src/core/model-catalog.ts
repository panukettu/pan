import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import type { ModelCatalogMap as CatalogMap, SessionModel } from "../types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isModel(value: unknown): value is SessionModel {
  return (
    isRecord(value) &&
    typeof value["name"] === "string" &&
    typeof value["label"] === "string" &&
    typeof value["id"] === "string" &&
    Array.isArray(value["efforts"]) &&
    value["efforts"].every((e) => typeof e === "string")
  );
}

function parseCatalog(raw: unknown): CatalogMap {
  if (!isRecord(raw)) {
    return {};
  }
  const out: CatalogMap = {};
  for (const [profile, models] of Object.entries(raw)) {
    if (Array.isArray(models) && models.every(isModel)) {
      out[profile] = models;
    }
  }
  return out;
}

function readCatalog(path: string): CatalogMap {
  if (!existsSync(path)) {
    return {};
  }
  try {
    return parseCatalog(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

/** Last-seen models per profile, persisted in `<home>/model-catalog.json` when changed. */
export class ModelCatalog {
  private readonly path: string;
  private readonly entries: CatalogMap;

  constructor(home: string) {
    this.path = nodePath.join(home, "model-catalog.json");
    this.entries = readCatalog(this.path);
  }

  get(profile: string): SessionModel[] {
    return this.entries[profile] ?? [];
  }

  all(): CatalogMap {
    return { ...this.entries };
  }

  update(profile: string, models: SessionModel[]) {
    if (models.length === 0) {
      return;
    }
    if (JSON.stringify(this.entries[profile] ?? null) === JSON.stringify(models)) {
      return;
    }
    this.entries[profile] = models;
    this.save();
  }

  private save() {
    mkdirSync(nodePath.dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.${crypto.randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.entries, null, 2)}\n`);
    renameSync(temp, this.path);
  }
}
