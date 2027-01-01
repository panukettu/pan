import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { nextNews } from "../src/shared/pull-request-news.ts";
import type {
  NewsState,
  PullRequestAlert,
  PullRequestNews,
  SeenPullRequest,
} from "../src/types.ts";
import { pullKey, type Workspace } from "./desk.ts";
import { reviewInFront } from "./focus.ts";
import { readGitHub, useAccounts } from "./github.ts";
import { usePR } from "./pull-session.ts";

function focused() {
  return document.hasFocus() && !document.hidden;
}
function foreground() {
  return reviewInFront() && !document.querySelector(".pull-plan-nav");
}
function useFocus() {
  const [active, setActive] = useState(focused);
  const [popover, setPopover] = useState(false);
  useEffect(() => {
    const update = () => setActive(focused());
    const controller = new AbortController();
    const { signal } = controller;
    globalThis.addEventListener("focus", update, { signal });
    globalThis.addEventListener("blur", update, { signal });
    document.addEventListener("visibilitychange", update, { signal });
    document.addEventListener(
      "toggle",
      () => setPopover(Boolean(document.querySelector(":popover-open"))),
      {
        capture: true,
        signal,
      },
    );
    return () => controller.abort();
  }, []);
  return { active, popover };
}
type Alerts = (alerts: PullRequestAlert[]) => void;
interface Schedule {
  connected: boolean;
  front: boolean;
  background: boolean;
  notify: boolean;
  send: Alerts;
}
function useTimer({ front, background }: Schedule, refresh: () => Promise<void>) {
  useEffect(() => {
    if (!front && !background) {
      return undefined;
    }
    const timer = setInterval(
      () => {
        if (background || foreground()) {
          void refresh();
        }
      },
      front ? 60_000 : 300_000,
    );
    return () => clearInterval(timer);
  }, [front, background, refresh]);
}
function useFeed(desk: Workspace, accounts: ReturnType<typeof useAccounts>, schedule: Schedule) {
  const [state, setState] = useState<NewsState | null>(null);
  const { active, refresh } = accounts;
  if (state && (!schedule.connected || state.login !== active?.login)) {
    setState(null);
  }
  useTimer(schedule, refresh);
  const receive = useEffectEvent((login: string, items: PullRequestNews[]) => {
    if (!schedule.connected || login !== active?.login) {
      return;
    }
    const answer = nextNews(state, { login, items, at: Date.now() });
    setState(answer.state);
    if (schedule.notify && !focused() && answer.alerts.length) {
      schedule.send(answer.alerts);
    }
  });
  const polling = useEffectEvent(() => (schedule.front && foreground()) || schedule.background);
  useEffect(() => {
    if (!active || active.state !== "ready" || !polling()) {
      return undefined;
    }
    let live = true;
    const read = async () => {
      const result = await readGitHub(async () => desk.api.pullRequestNews(active.login));
      if (live && result.kind === "ok") {
        receive(active.login, result.value);
      }
    };
    void read();
    return () => {
      live = false;
    };
  }, [desk, active]);
  return state;
}
function useSeen(desk: Workspace) {
  const [seen, setSeen] = useState(new Map<string, SeenPullRequest>());
  const mark = useCallback(
    async ({ pr, head, updatedAt }: SeenPullRequest) => {
      const shown = { pr, head, updatedAt };
      try {
        await desk.api.seePullRequest(shown);
        setSeen((old) => {
          const key = pullKey(pr);
          const previous = old.get(key);
          if (previous && Date.parse(previous.updatedAt) > Date.parse(updatedAt)) {
            return old;
          }
          return new Map(old).set(key, shown);
        });
      } catch {
        // Leave the dots until the next successful read.
      }
    },
    [desk],
  );
  return { seen, mark };
}
function alreadySeen(item: PullRequestNews, last?: SeenPullRequest) {
  if (!last) {
    return false;
  }
  const elapsed = Date.parse(last.updatedAt) - Date.parse(item.updatedAt);
  return elapsed > 0 || (elapsed === 0 && last.head === item.head);
}
function flags(items: PullRequestNews[], seen: Map<string, SeenPullRequest>) {
  const dots = new Map<string, PullRequestNews>();
  for (const item of items) {
    const key = pullKey(item.pr);
    const last = seen.get(key);
    if (!alreadySeen(item, last) && (item.unread || item.pushed)) {
      dots.set(key, item);
    }
  }
  return dots;
}
function online(desk: Workspace) {
  const { connection, host } = desk.snapshot();
  return connection === "connected" && Boolean(host?.capabilities.includes("github"));
}
function useSchedule(desk: Workspace, covered: boolean, send: Alerts) {
  const { pulls } = desk.snapshot();
  const connected = online(desk);
  const [notify, setNotify] = useState(() => localStorage.getItem("notifyPulls") === "true");
  const save = (on: boolean) => {
    localStorage.setItem("notifyPulls", String(on));
    setNotify(on);
  };
  const { active: focus, popover } = useFocus();
  const open = Boolean(pulls) && connected;
  const front = focus && open && !covered && !popover;
  const background = !focus && notify && connected;
  return { open, front, background, notify, connected, setNotify: save, send };
}
export function useActivity(desk: Workspace, covered: boolean, send: Alerts) {
  const schedule = useSchedule(desk, covered, send);
  const accounts = useAccounts(desk, schedule.open);
  const state = useFeed(desk, accounts, schedule);
  const { seen, mark } = useSeen(desk);
  const current = state && state.login === accounts.active?.login ? state.items : [];
  const { front, notify, setNotify } = schedule;
  return { accounts, front, notify, setNotify, mark, dots: flags(current, seen) };
}
export const ActivityContext = createContext<ReturnType<typeof useActivity> | null>(null);
export function usePullActivity() {
  const context = useContext(ActivityContext);
  if (!context) {
    throw new Error("missing pull request activity");
  }
  return context;
}
export function useSeenPage() {
  const { front, mark, accounts } = usePullActivity();
  const { pull, loading, writing, moved, failure } = usePR();
  const shown = useRef<typeof pull>(undefined);
  const visible = front && !accounts.problem && accounts.active?.state === "ready";
  useEffect(() => {
    if (
      visible &&
      !loading &&
      !writing &&
      !moved &&
      !failure &&
      focused() &&
      shown.current !== pull
    ) {
      shown.current = pull;
      void mark(pull);
    }
  }, [pull, visible, loading, writing, moved, failure, mark]);
}
