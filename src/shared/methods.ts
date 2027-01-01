import type { PanMethod } from "../types.ts";
import { parseJson, wire } from "./wire.ts";

const METHOD_SET = {
  hostInfo: true,
  resolveDir: true,
  listFiles: true,
  listFolder: true,
  fileChanges: true,
  previewFile: true,
  branchReview: true,
  branchDiff: true,
  review: true,
  reviewVersion: true,
  reviewPatch: true,
  showReview: true,
  githubAccounts: true,
  switchGitHub: true,
  pullRequests: true,
  pullRequest: true,
  pullRequestDiscussion: true,
  writePullRequest: true,
  checkDetail: true,
  pullRequestChoices: true,
  pushPlan: true,
  pushBranch: true,
  createPullRequest: true,
  pullRequestNews: true,
  seePullRequest: true,
  gitStatus: true,
  shell: true,
  cancelShell: true,
  sessions: true,
  searchTranscripts: true,
  detail: true,
  arena: true,
  arenas: true,
  start: true,
  orchestrate: true,
  wait: true,
  send: true,
  updateQueue: true,
  interrupt: true,
  configure: true,
  rename: true,
  archive: true,
  curate: true,
  enhance: true,
  runCommand: true,
  answer: true,
  release: true,
  handoff: true,
  consult: true,
  ask: true,
  keep: true,
  discard: true,
  img: true,
  usage: true,
  profiles: true,
  providerStatus: true,
  updateProvider: true,
  groups: true,
  pending: true,
  terminal: true,
  amphetamine: true,
  settings: true,
  pruneWorktrees: true,
  previewPrune: true,
  bootstrap: true,
  catalog: true,
  classify: true,
  webSearch: true,
  webReader: true,
  mcpTools: true,
  mcpCall: true,
  mcpServers: true,
  mcpOAuth: true,
  version: true,
} satisfies Record<PanMethod, true>;

export const METHODS: PanMethod[] = Object.keys(METHOD_SET).filter(isMethod);

export function isMethod(value: unknown): value is PanMethod {
  return typeof value === "string" && Object.hasOwn(METHOD_SET, value);
}

/** A WebSocket frame as a JSON object; malformed JSON, arrays and scalars are null. */
export function parseFrame(raw: string): Record<string, unknown> | null {
  const value = parseJson(raw);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return wire<Record<string, unknown>>(value);
}
