import type { Dispatch, RefObject, SetStateAction } from "react";

import type {
  GitInfo,
  ReviewNote,
  PermissionMode,
  QueuedMessage,
  SessionCommand,
  SessionModel,
  StartAgent,
  StartRequest,
} from "../src/client/client.ts";
import type { SavedDraft } from "../src/shared/drafts.ts";
import type { PullRequestAction, PullRequestThread, LineAnchor } from "../src/types.ts";
import type { Workspace } from "./desk.ts";

/** What the host shell gives the composer: git status, the start folder and a native folder picker. */
export interface Project {
  branch: (cwd: string) => Promise<GitInfo | null>;
  initialFolder: string;
  folder: (path: string) => Promise<string>;
}

export type ReviewEntry =
  | (LineAnchor & { id: string; thread: PullRequestThread })
  | ReviewDraft
  | (ReviewNote & { id: string });

export interface ReviewDraft extends ReviewNote {
  id: string;
  quote: string;
  input?: string;
}

export type Edit = (change: (entry: SavedDraft) => SavedDraft, key?: string) => void;

/** One suggestion row; `value` is the draft after picking it. */
export interface Suggestion {
  key: string;
  label: string;
  hint: string;
  about: string;
  value: string;
  session: boolean;
  cursor?: number;
}

/** What the target offers the composer. */
export interface Offer {
  commands: SessionCommand[];
  models: SessionModel[];
  model: string | null;
  profiles: string[];
}

/** What a command run reports back to the composer. */
export interface Outcome {
  done: boolean;
  notice?: string;
}

/** Composer state the commands it owns read and change. */
export interface Route {
  desk: Workspace;
  request: StartRequest;
  cwd: string;
  pickModel: () => void;
  restore: () => void;
}

export interface Recall {
  index: number;
  stash: SavedDraft;
}

export interface Enhance {
  original: SavedDraft;
  pending: boolean;
}

export interface Highlight {
  text: string;
  index: number;
}

export interface LaunchTarget {
  cwd: string;
  agents: StartAgent[] | null;
}

/** A draft outside its composer; `key` is the session it belongs to, empty for a new one. */
export interface Held {
  key: string;
  draft: SavedDraft;
  /** what a new session would be launched with when this was sent */
  target?: LaunchTarget;
}

/** The unsaved text of a queued message; `id` is its session. */
export interface QueueEdit {
  id: string;
  message: QueuedMessage;
  text: string;
  saving: boolean;
}

export interface Drafts {
  drafts: Record<string, SavedDraft>;
  sending: Held[];
  /** given back while their composer held newer text */
  kept: Held[];
  edits: QueueEdit[];
}

/** What lives across sessions: drafts, history, launch choices. */
export interface Store extends Drafts {
  update: (change: (all: Drafts) => Drafts) => void;
  edit: (key: string, change: (entry: SavedDraft) => SavedDraft) => void;
  lines: string[];
  remember: (text: string) => void;
  agents: StartAgent[] | null;
  setAgents: (agents: StartAgent[]) => void;
}

export interface Refs {
  model: RefObject<HTMLSelectElement | null>;
  file: RefObject<HTMLInputElement | null>;
  input: RefObject<HTMLTextAreaElement | null>;
}

/** One target's composer: its draft, the launch choices and the transient panels. */
export interface Composer {
  desk: Workspace;
  project: Project;
  store: Store;
  key: string;
  entry: SavedDraft;
  edit: Edit;
  setText: (text: string, cursor?: number) => void;
  setCursor: (cursor: number) => void;
  permissions: PermissionMode;
  agents: StartAgent[];
  cwd: string;
  rows: Suggestion[];
  active: number;
  setHighlight: (highlight: Highlight) => void;
  dismiss: (text: string) => void;
  recall: Recall;
  setRecall: (recall: Recall) => void;
  searching: boolean;
  setSearching: (searching: boolean) => void;
  review: Enhance | null;
  setReview: Dispatch<SetStateAction<Enhance | null>>;
  tuning: string;
  setTuning: (profile: string) => void;
  notice: string;
  notify: (notice: string) => void;
  sending: boolean;
  setSending: (sending: boolean) => void;
  refs: Refs;
}

export type PullText =
  | Extract<PullRequestAction, { kind: "comment" | "edit" | "conversation" }>
  | Omit<Extract<PullRequestAction, { kind: "submit" }>, "review">;
export interface PullDraft {
  id: string;
  head: string;
  base?: string;
  label: string;
  action: PullText;
  suggestion?: string;
}
