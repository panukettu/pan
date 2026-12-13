import type { Dispatch, RefObject, SetStateAction } from "react";

import type {
  GitInfo,
  PermissionMode,
  SessionCommand,
  SessionModel,
  StartAgent,
  StartRequest,
} from "../src/client/client.ts";
import type { Workspace } from "./desk.ts";

/** What the host shell gives the composer: git status, the start folder and a native folder picker. */
export interface Project {
  branch: (cwd: string) => Promise<GitInfo | null>;
  initialFolder: string;
  folder: (path: string) => Promise<string>;
}

/** An attached image: the path the host reads, and a preview when the browser has its bytes. */
export interface Picture {
  path: string;
  name: string;
  preview: string;
}

export interface DraftEntry {
  text: string;
  images: Picture[];
}

export type Edit = (change: (entry: DraftEntry) => DraftEntry, key?: string) => void;

/** One suggestion row; `value` is the draft after picking it. */
export interface Suggestion {
  key: string;
  label: string;
  hint: string;
  about: string;
  value: string;
  session: boolean;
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
  setPermissions: (mode: PermissionMode) => void;
  pickModel: () => void;
  restore: () => void;
}

export interface Recall {
  index: number;
  stash: string;
}

export interface Enhance {
  original: string;
  pending: boolean;
}

export interface Highlight {
  text: string;
  index: number;
}

/** What lives across sessions: drafts, history, launch choices. */
export interface Store {
  drafts: Record<string, DraftEntry>;
  edit: (key: string, change: (entry: DraftEntry) => DraftEntry) => void;
  lines: string[];
  remember: (text: string) => void;
  chosen: PermissionMode | null;
  setChosen: (mode: PermissionMode) => void;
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
  entry: DraftEntry;
  edit: Edit;
  setText: (text: string) => void;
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
