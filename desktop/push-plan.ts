import { useEffect, useEffectEvent, useRef, useState } from "react";

import type {
  CreatePullRequest,
  CreatePullRequestResult,
  GitHubAccounts,
  GitHubResult,
  PullRequestRef,
  PullRequestWriteResult,
  PushPlan,
  PushRequest,
} from "../src/types.ts";
import type { Workspace } from "./desk.ts";
import { failureText, readGitHub } from "./github.ts";
import { usePullActivity } from "./pull-news.ts";

type Result = CreatePullRequestResult | PullRequestWriteResult;
type Request = PushRequest | CreatePullRequest;
export interface PlanProps {
  desk: Workspace;
  login: string;
  sessionId: string;
  open: (pr: PullRequestRef) => void;
  accept: (accounts: GitHubAccounts) => void;
}
interface Publication {
  task: Promise<Result>;
  status: string;
}
const pending = new Map<string, Publication>();
async function send(desk: Workspace, request: Request, created?: () => void): Promise<Result> {
  try {
    if (!("base" in request)) {
      return await desk.api.pushBranch(request);
    }
    const result = await desk.api.createPullRequest(request);
    if (result.kind === "created") {
      created?.();
    }
    return result;
  } catch {
    return { kind: "unknown" };
  }
}
function outcome(result: Result, login: string) {
  switch (result.kind) {
    case "unknown": {
      return "outcome unknown · compare with GitHub";
    }
    case "done": {
      return "branch pushed";
    }
    case "stale": {
      return "push plan changed";
    }
    case "headMoved":
    case "reviewChanged": {
      return "branch changed · plan refreshed";
    }
    case "accountChanged": {
      return "account changed";
    }
    case "created": {
      return "pull request created";
    }
    default: {
      return failureText(result, login);
    }
  }
}
function receipt(req: Request) {
  const { target } = req;
  const push = `${target.owner}/${target.repo} · ${target.branch} · ${target.commit}`;
  if (!("base" in req)) {
    return push;
  }
  const { owner, repo, branch } = req.base;
  return [
    push,
    `→ ${owner}/${repo} · ${branch}`,
    req.draft ? "draft" : "ready for review",
    req.title,
    req.body,
  ].join("\n");
}
function useLock({ desk, login, sessionId }: PlanProps) {
  const key = JSON.stringify(["github.publish", desk.snapshot().remote, login, sessionId]);
  const [compare, setCompare] = useState(() => localStorage.getItem(key));
  const lock = (request: Request | null) => {
    try {
      const text = request && receipt(request);
      if (text) {
        localStorage.setItem(key, text);
      } else {
        localStorage.removeItem(key);
      }
      setCompare(text);
      return true;
    } catch (error) {
      desk.report(error);
      return false;
    }
  };
  return { key, compare, lock };
}
function useReader(props: PlanProps) {
  const { desk, login, sessionId, open } = props;
  const [result, setResult] = useState<GitHubResult<PushPlan>>();
  const [busy, setBusy] = useState(true);
  const generation = useRef(0);
  const read = async (auto: boolean) => {
    generation.current += 1;
    const ticket = generation.current;
    setBusy(true);
    const next = await readGitHub(async () => desk.api.pushPlan({ login, sessionId }));
    if (ticket !== generation.current) {
      return;
    }
    setBusy(false);
    setResult(next);
    if (next.kind === "ok" && auto) {
      const { target, create } = next.value;
      if (create?.existing && target.commit === target.remote) {
        open(create.existing);
      }
    }
  };
  return { busy, setBusy, result, read, generation };
}
function finishWrite(key: string, response: Result, lock: ReturnType<typeof useLock>["lock"]) {
  pending.delete(key);
  if (response.kind !== "unknown") {
    lock(null);
  }
}
function usePublisher(props: PlanProps) {
  const { login, accept, open } = props;
  const { key, compare, lock } = useLock(props);
  const { busy, setBusy, result, read, generation } = useReader(props);
  const [message, setMessage] = useState("");
  const settle = async (task: Promise<Result>) => {
    const { current } = generation;
    const response = await task;
    finishWrite(key, response, lock);
    if (current !== generation.current) {
      return;
    }
    setMessage(outcome(response, login));
    if (response.kind === "accountChanged") {
      return accept(response.accounts);
    }
    if (response.kind === "created") {
      return open(response.pr);
    }
    await read(response.kind === "done");
  };
  return {
    key,
    compare,
    lock,
    busy,
    setBusy,
    result,
    read,
    generation,
    message,
    setMessage,
    settle,
  };
}
function useRefresh({ generation, key, read, settle, compare }: ReturnType<typeof usePublisher>) {
  const initial = useEffectEvent(() => {
    const publication = pending.get(key);
    if (publication) {
      void settle(publication.task);
    } else {
      void read(!compare);
    }
  });
  const refresh = useEffectEvent(() => {
    if (!pending.has(key)) {
      void read(!compare);
    }
  });
  useEffect(() => {
    queueMicrotask(initial);
    globalThis.addEventListener("focus", refresh);
    return () => {
      generation.current += 1;
      globalThis.removeEventListener("focus", refresh);
    };
  }, [key, generation]);
}
function useSend(desk: Workspace, plan?: GitHubResult<PushPlan>) {
  const { mark } = usePullActivity();
  const record = async (pr: PullRequestRef, commit: string) => {
    const fresh = await readGitHub(async () => desk.api.pullRequest(pr));
    if (fresh.kind === "ok" && fresh.value.head === commit) {
      await mark(fresh.value);
    }
  };
  return async (request: Request, created?: () => void) => {
    const result = await send(desk, request, created);
    if (result.kind === "done" && plan?.kind === "ok" && plan.value.pr) {
      void record(plan.value.pr, request.target.commit);
    }
    return result;
  };
}
export function usePlan(props: PlanProps) {
  const { desk } = props;
  const publisher = usePublisher(props);
  useRefresh(publisher);
  const { key, compare, lock, busy, setBusy, result, read, message, setMessage, settle } =
    publisher;
  const publish = useSend(desk, result);
  const write = (request: Request, created?: () => void) => {
    if (busy || compare || pending.has(key) || !lock(request)) {
      return;
    }
    setBusy(true);
    const task = publish(request, created);
    pending.set(key, {
      task,
      status: "base" in request ? "creating pull request…" : "pushing branch…",
    });
    void settle(task);
  };
  return {
    busy,
    status: pending.get(key)?.status ?? "checking branch…",
    result,
    message,
    read,
    write,
    compare,
    compared: () => {
      if (lock(null)) {
        setMessage("");
      }
    },
  };
}
