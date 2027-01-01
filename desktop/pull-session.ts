import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
} from "react";

import { parseJson, wire } from "../src/shared/wire.ts";
import type {
  ReviewNote,
  GitHubAccounts,
  GitHubFailure,
  PullRequest,
  PullRequestAction,
  PullRequestDiscussion,
  PullRequestRef,
  PullRequestWriteResult,
} from "../src/types.ts";
import type { PullDraft, PullText } from "./composer-types.ts";
import { pullKey, type PullPlace, type Workspace } from "./desk.ts";
import { failureText, readGitHub } from "./github.ts";

interface State {
  revision: number;
  pull?: PullRequest;
  discussion?: PullRequestDiscussion;
  editor?: PullDraft;
  failure?: GitHubFailure;
  message?: string;
  moved?: "head" | "base";
  compare?: boolean;
  loading?: boolean;
  writing?: boolean;
}
interface Saved {
  drafts: PullDraft[];
  compare?: boolean;
}

function storageKey(desk: Workspace, pr: PullRequestRef) {
  return JSON.stringify([desk.snapshot().remote, pullKey(pr)]);
}
function started({ action }: PullDraft) {
  return Boolean(action.body) || (action.kind === "submit" && action.verdict !== "comment");
}
const posting = new Map<string, PullSession>();
class Drafts {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly key: string;
  saved: Saved = { drafts: [] };
  private readonly desk: Workspace;
  constructor(desk: Workspace, pr: PullRequestRef) {
    this.desk = desk;
    this.key = `github.drafts.${storageKey(desk, pr)}`;
  }
  restore() {
    const raw = parseJson(localStorage.getItem(this.key) ?? "");
    this.saved = wire<Saved>(raw) ?? { drafts: [] };
  }
  store(next: Saved) {
    clearTimeout(this.timer);
    try {
      if (next.drafts.length || next.compare) {
        localStorage.setItem(this.key, JSON.stringify(next));
      } else {
        localStorage.removeItem(this.key);
      }
      this.saved = next;
      return true;
    } catch (error) {
      this.desk.report(error);
      return false;
    }
  }
  flush = () => {
    this.store(this.saved);
  };
  lock(draft?: PullDraft) {
    if (draft) {
      this.update(draft);
    }
    return this.store({ ...this.saved, compare: true });
  }
  unlock(posted?: PullDraft) {
    if (posted) {
      this.remove(posted);
    }
    return this.store({ drafts: this.saved.drafts });
  }
  remove({ id }: PullDraft) {
    this.saved = { ...this.saved, drafts: this.saved.drafts.filter((d) => d.id !== id) };
  }
  update(draft: PullDraft) {
    this.remove(draft);
    if (started(draft)) {
      this.saved = { ...this.saved, drafts: [...this.saved.drafts, draft] };
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(this.flush, 200);
  }
}
function draftBase(action: PullText, pull: PullRequest) {
  return action.kind === "comment" && "path" in action.on ? pull.baseBranch : undefined;
}
function changedDiff(old: PullRequest | undefined, pull: PullRequest) {
  if (!old) {
    return undefined;
  }
  if (old.head !== pull.head) {
    return "head";
  }
  return old.baseBranch !== pull.baseBranch ? "base" : undefined;
}
export function currentDraft(draft: PullDraft, pull: PullRequest) {
  return draft.head === pull.head && draft.base === draftBase(draft.action, pull);
}
function replacing({ editor, revision }: State, pull: PullRequest): Partial<State> {
  return {
    editor: editor && currentDraft(editor, pull) ? editor : undefined,
    discussion: undefined,
    revision: revision + 1,
  };
}
type Accept = (accounts: GitHubAccounts) => void;

const messages = {
  stale: "changed on GitHub · reloaded",
  reviewChanged: "pending review changed",
};
function diffWritten(result: PullRequestWriteResult, action: PullRequestAction) {
  return (
    result.kind === "done" &&
    (action.kind === "updateBranch" || (action.kind === "change" && action.field === "base"))
  );
}
function agentComment(note: ReviewNote): PullText {
  const { path, side, startLine, line, text } = note;
  return {
    kind: "comment",
    on: { path, side, startLine, line },
    body: text,
    pending: false,
  };
}
class PullSession {
  state: State = { revision: 0 };
  readonly drafts: Drafts;
  readonly place: PullPlace;
  private ticket = 0;
  private guarded = false;
  private notify?: () => void;
  private asked = false;
  private timer?: ReturnType<typeof setTimeout>;
  readonly desk: Workspace;
  readonly pr: PullRequestRef;
  private readonly accept: Accept;
  constructor(desk: Workspace, pr: PullRequestRef, accept: Accept) {
    this.desk = desk;
    this.pr = pr;
    this.place = desk.places.get(pullKey(pr)) ?? {};
    if (!desk.snapshot().pulls?.request && this.place.pull) {
      const { pull, discussion } = this.place;
      this.state = { revision: 0, pull, discussion, loading: true };
    }
    this.accept = accept;
    this.drafts = new Drafts(desk, pr);
  }
  snapshot = () => this.state;
  subscribe = (notify: () => void) => {
    this.notify = notify;
    return () => {
      this.notify = undefined;
    };
  };
  private change(patch: Partial<State>) {
    this.state = { ...this.state, ...patch };
    this.notify?.();
  }
  /** From the first refresh or the user's first change on, a new head or base waits for a reload. */
  touch = () => {
    this.guarded = true;
  };
  private readonly input = ({ target }: Event) => {
    const field = ".pull-view :is(input, select, textarea):not(.pull-since)";
    if (target instanceof Element && target.matches(field)) {
      this.touch();
    }
  };
  start = () => {
    // The previous view of this PR flushes its drafts on unmount.
    if (!this.state.writing) {
      this.drafts.restore();
      this.change({ compare: this.drafts.saved.compare, loading: false });
    }
    this.focus();
    document.addEventListener("visibilitychange", this.drafts.flush);
    globalThis.addEventListener("pagehide", this.drafts.flush);
    globalThis.addEventListener("blur", this.drafts.flush);
    globalThis.addEventListener("focus", this.focus);
    globalThis.addEventListener("input", this.input);
    return () => {
      this.drafts.flush();
      document.removeEventListener("visibilitychange", this.drafts.flush);
      globalThis.removeEventListener("pagehide", this.drafts.flush);
      globalThis.removeEventListener("blur", this.drafts.flush);
      clearTimeout(this.timer);
      globalThis.removeEventListener("focus", this.focus);
      globalThis.removeEventListener("input", this.input);
    };
  };
  private readonly focus = () => {
    if (!this.state.loading && !this.state.writing && !this.state.moved) {
      void this.load();
    }
  };
  private recheck(pull: PullRequest) {
    if (this.asked || pull.state !== "open" || pull.merge !== "unknown") {
      return;
    }
    this.asked = true;
    this.timer = setTimeout(() => {
      if (document.hasFocus() && this.notify) {
        this.focus();
      }
    }, 5000);
  }
  reload = () => {
    if (!this.state.writing) {
      void this.load(true);
    }
  };
  async checkSnapshot(version?: string) {
    const { pull, writing } = this.state;
    const matches = pull && version === `${pull.baseBranch}@${pull.head}`;
    if (!matches && !writing) {
      await this.load();
    }
    return !this.state.moved;
  }
  private async load(reload = false) {
    this.ticket += 1;
    const { ticket } = this;
    this.change({ loading: true });
    const result = await readGitHub(async () => this.desk.api.pullRequest(this.pr));
    if (ticket !== this.ticket) {
      return;
    }
    if (result.kind !== "ok") {
      this.change({ failure: result, loading: false });
      return;
    }
    await this.present(ticket, result.value, reload);
  }
  private async present(ticket: number, pull: PullRequest, reload: boolean) {
    const { pull: shown, editor, revision } = this.state;
    const changed = changedDiff(shown, pull);
    if (changed && !reload && (this.guarded || editor)) {
      this.change({ moved: changed, loading: false });
      return;
    }
    this.guarded = true;
    this.recheck(pull);
    this.change({
      pull,
      failure: undefined,
      moved: undefined,
      ...(reload && { revision: revision + 1 }),
      ...(changed && replacing(this.state, pull)),
    });
    Object.assign(this.place, { pull, discussion: this.state.discussion });
    await this.discuss(ticket, pull);
  }
  private async discuss(ticket: number, pull: PullRequest) {
    const talk = await readGitHub(async () => this.desk.api.pullRequestDiscussion(this.pr));
    if (ticket !== this.ticket) {
      return;
    }
    if (talk.kind !== "ok") {
      this.change({ failure: talk, loading: false });
    } else if (talk.value.head !== pull.head) {
      this.change({ moved: "head", loading: false });
    } else {
      this.place.discussion = talk.value;
      this.change({ discussion: talk.value, loading: false });
    }
  }
  private blocked = false;
  access(blocked: boolean) {
    if (this.blocked === blocked) {
      return;
    }
    this.blocked = blocked;
    this.change({});
    if (!blocked) {
      this.focus();
    }
  }
  get locked() {
    const { discussion, loading, writing, moved, compare, failure } = this.state;
    return Boolean(
      this.blocked || !discussion || loading || writing || moved || compare || failure,
    );
  }
  adopt(opener: HTMLElement, note: ReviewNote, label: string) {
    const { pull } = this.state;
    if (!pull || this.locked) {
      return;
    }
    const action = agentComment(note);
    const id = JSON.stringify(["agent", pull.head, pull.baseBranch, action]);
    const existing = this.drafts.saved.drafts.find((d) => d.id === id);
    if (existing) {
      return this.show({ ...existing }, opener);
    }
    const draft: PullDraft = {
      action,
      head: pull.head,
      base: pull.baseBranch,
      id,
      label,
    };
    this.drafts.update(draft);
    this.drafts.flush();
    this.show(draft, opener);
  }
  private opener?: HTMLElement;
  open = (opener: HTMLElement, action: PullText, label: string, suggestion?: string) => {
    const { pull, writing } = this.state;
    if (!pull || writing) {
      return;
    }
    const { head } = pull;
    const base = draftBase(action, pull);
    const id = JSON.stringify([head, { ...action, base, body: undefined }]);
    const saved = this.drafts.saved.drafts.find((d) => d.id === id);
    this.show(saved ?? { id, action, head, base, label, suggestion }, opener);
  };
  show = (editor?: PullDraft, opener?: HTMLElement) => {
    if (editor) {
      this.opener = opener;
    }
    this.change({ editor });
  };
  restoreFocus() {
    const previous = this.opener;
    this.opener = undefined;
    if (!previous || document.activeElement !== document.body) {
      return;
    }
    previous.focus();
    if (document.activeElement === document.body) {
      document.querySelector<HTMLElement>(".pull-tabs [aria-pressed=true]")?.focus();
    }
  }
  forget = (draft: PullDraft) => {
    this.drafts.remove(draft);
    this.drafts.flush();
    this.show();
  };
  compared = () => {
    if (this.drafts.unlock()) {
      this.change({ compare: false });
    }
  };
  private async send(head: string, action: PullRequestAction): Promise<PullRequestWriteResult> {
    try {
      return await this.desk.api.writePullRequest({ pr: this.pr, head, action });
    } catch {
      return { kind: "unknown" };
    }
  }
  private beginWrite(draft?: PullDraft) {
    const { pull } = this.state;
    if (!pull || this.locked) {
      return undefined;
    }
    if (!this.drafts.lock(draft)) {
      this.change({ message: "could not save GitHub draft · nothing sent" });
      return undefined;
    }
    posting.set(storageKey(this.desk, this.pr), this);
    this.change({ writing: true, message: undefined });
    return pull;
  }
  write = async (action: PullRequestAction, draft?: PullDraft, remove = false) => {
    const pull = this.beginWrite(draft);
    if (!pull) {
      return undefined;
    }
    const result = await this.send(pull.head, action);
    await (result.kind === "done" && action.kind === "merge" && remove
      ? this.deleteAfterMerge(pull.head)
      : this.settle(result, action, draft));
    posting.delete(storageKey(this.desk, this.pr));
    this.change({ writing: false });
    return result.kind;
  };
  private async deleteAfterMerge(head: string) {
    const action = { kind: "headBranch", exists: false } as const;
    const result = await this.send(head, action);
    await this.settle(result, action);
    if (result.kind !== "done") {
      const message = `merged · delete branch · ${this.state.message ?? result.kind}`;
      this.change({ message });
      if (result.kind === "accountChanged") {
        this.desk.report(message);
      }
      if (result.kind !== "unknown") {
        await this.load();
      }
    }
  }
  private async settle(
    result: PullRequestWriteResult,
    action: PullRequestAction,
    draft?: PullDraft,
  ) {
    const done = result.kind === "done";
    if (result.kind !== "unknown" && !this.drafts.unlock(done ? draft : undefined)) {
      this.change({ compare: true });
    }
    if (done && (draft || action.kind === "discard")) {
      this.show();
    }
    if (diffWritten(result, action)) {
      this.place.pull = undefined;
      await this.load(true);
      return;
    }
    await this.finish(result);
  }
  private async finish(result: PullRequestWriteResult) {
    switch (result.kind) {
      case "done": {
        if (result.recordedOn) {
          this.change({ message: `review recorded on ${result.recordedOn}` });
        }
        break;
      }
      case "accountChanged": {
        return this.accept(result.accounts);
      }
      case "headMoved": {
        return this.change({ moved: "head" });
      }
      case "unknown": {
        this.change({ compare: true });
        break;
      }
      case "stale":
      case "reviewChanged": {
        this.change({ message: messages[result.kind] });
        break;
      }
      default: {
        return this.change({ message: failureText(result, this.pr.login) });
      }
    }
    await this.load();
  }
}

export function useSession(desk: Workspace, pr: PullRequestRef, accept: Accept, blocked: boolean) {
  const session = useMemo(
    () => posting.get(storageKey(desk, pr)) ?? new PullSession(desk, pr, accept),
    [desk, pr, accept],
  );
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  useLayoutEffect(() => session.access(blocked), [session, blocked]);
  useEffect(() => session.start(), [session]);
  return { ...state, session, failure: blocked ? undefined : state.failure };
}
export const PullContext = createContext<ReturnType<typeof useSession> | null>(null);
/** Tells the open pull request of a change that isn't typed into a field. */
export const TouchContext = createContext<(() => void) | undefined>(undefined);
export function usePR() {
  const value = useContext(PullContext);
  if (!value?.pull) {
    throw new Error("no pull request");
  }
  return { ...value, pull: value.pull, login: value.session.pr.login };
}
