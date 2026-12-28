import {
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import type { Item, PendingPrompt, SessionDetail } from "../src/client/client.ts";
import type { WorkItem } from "../src/shared/agent-output.ts";
import { twoDigits } from "../src/shared/format.ts";
import { locateHit } from "../src/shared/transcript-search.ts";
import { dispatch, requestKey, useAction, visibleRequest } from "./actions.ts";
import { promptKey, type Opened, type Workspace } from "./desk.ts";
import { focusComposer } from "./focus.ts";
import { Icon } from "./icons.tsx";
import { Mascot, type Mood } from "./mascot.tsx";
import { Clipboard, useClipboard } from "./thread-clipboard.ts";
import { Find } from "./thread-find.tsx";
import { Timeline } from "./thread-timeline.tsx";
import { History, type ShowPage } from "./thread-work.tsx";

export { Markdown } from "./thread-markdown.tsx";

interface ThreadProps {
  detail: SessionDetail;
  mood: Mood;
  desk: Workspace;
}

type Mode = "transcript" | "find" | "timeline" | "restoredTimeline";
const timelines = new WeakSet<Workspace>();
const expandedSessions = new WeakMap<Workspace, Set<string>>();

function useExpanded(desk: Workspace, session: string) {
  const [expanded, setExpanded] = useState(() => expandedSessions.get(desk)?.has(session) ?? false);
  useAction((id) => {
    if (id !== "thread.expand") {
      return;
    }
    const sessions = expandedSessions.get(desk) ?? new Set<string>();
    if (expanded) {
      sessions.delete(session);
    } else {
      sessions.add(session);
    }
    expandedSessions.set(desk, sessions);
    setExpanded(!expanded);
  });
  return expanded;
}

function useClose(mode: Mode, close: () => void) {
  useEffect(() => {
    if (mode === "transcript") {
      return undefined;
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) {
        return;
      }
      if (event.key === "Escape" || (event.ctrlKey && event.key === "c")) {
        event.preventDefault();
        close();
      }
    };
    globalThis.addEventListener("keydown", keydown);
    return () => globalThis.removeEventListener("keydown", keydown);
  }, [mode, close]);
}

function initialMode(desk: Workspace, opened: Opened | null): Mode {
  if (opened) {
    return "find";
  }
  return timelines.has(desk) ? "restoredTimeline" : "transcript";
}

/** The search hit this session's transcript opens at: what find starts with, and the message it came from. */
function useHit(desk: Workspace, { session, items }: SessionDetail) {
  const { found } = desk.snapshot();
  const opened = found?.hit.sessionId === session.id ? found : null;
  const row = useMemo(
    () => (opened ? locateHit(items, opened.hit, opened.nth) : null),
    [items, opened],
  );
  const { hit } = opened ?? {};
  const query = hit ? hit.excerpt.slice(hit.start, hit.end) : "";
  return { opened, find: { seq: opened?.seq ?? 0, query, row } };
}

interface FindOpening {
  session: string;
  opened: Opened | null;
  setMode: (mode: Mode) => void;
}

/** Find opened for a search hit starts at it; opened by hand, it starts empty. */
function useOpenFind(desk: Workspace, { session, opened, setMode }: FindOpening) {
  const shown = useRef(opened?.seq ?? 0);
  return () => {
    const { found } = desk.snapshot();
    if (found && found.seq !== shown.current && found.hit.sessionId === session) {
      shown.current = found.seq;
    } else {
      desk.clearFound();
    }
    timelines.delete(desk);
    setMode("find");
    document.querySelector<HTMLInputElement>(".thread-find input")?.select();
  };
}

function useView(desk: Workspace, detail: SessionDetail) {
  const { opened, find } = useHit(desk, detail);
  const [mode, setMode] = useState<Mode>(() => initialMode(desk, opened));
  const timeline = mode === "timeline" || mode === "restoredTimeline";
  const openFind = useOpenFind(desk, { session: detail.session.id, opened, setMode });

  const close = useCallback(() => {
    timelines.delete(desk);
    desk.clearFound();
    setMode("transcript");
    focusComposer({ force: true });
  }, [desk]);
  useClose(mode, close);

  useAction((id) => {
    if (id === "thread.find") {
      openFind();
    }
    if (id === "thread.timeline") {
      desk.clearFound();
      if (timeline) {
        close();
      } else {
        timelines.add(desk);
        setMode("timeline");
      }
    }
    if (id === "session.waiting") {
      close();
    }
  });
  return { mode, timeline, close, find };
}

function position(pane: HTMLElement) {
  const top = pane.scrollTop;
  return { top, bottom: top + pane.clientHeight };
}

type Position = ReturnType<typeof position>;

function stillPinned(pin: Position | null, pane: HTMLElement) {
  if (!pin) {
    return false;
  }
  // WebKit can clamp the top to the old bottom before ResizeObserver sees a taller pane.
  const clamped = Math.max(0, pin.bottom - pane.clientHeight);
  return pane.scrollTop === pin.top || Math.abs(pane.scrollTop - clamped) <= 1;
}

function observeSize(node: HTMLElement | null, pin: RefObject<Position | null>, jump: () => void) {
  if (!node?.firstElementChild) {
    return undefined;
  }
  const resize = new ResizeObserver(() => {
    if (pin.current && node.clientHeight) {
      jump();
    }
  });
  resize.observe(node);
  resize.observe(node.firstElementChild);
  return () => resize.disconnect();
}

interface Hold {
  opening: number;
  items: Item[];
  pane: RefObject<HTMLDivElement | null>;
  pinnedRef: RefObject<Position | null>;
  heldRef: RefObject<boolean>;
  setPaused: (paused: (before: Item[] | null) => Item[] | null) => void;
}

/** What the user scrolls the transcript with, unlike find centering a match. */
const USER_SCROLL = ["wheel", "pointerdown", "keydown"] as const;

function releaseOnScroll({ pane, heldRef }: Pick<Hold, "pane" | "heldRef">) {
  const node = pane.current;
  if (!node) {
    return undefined;
  }
  const release = () => {
    heldRef.current = false;
  };
  for (const kind of USER_SCROLL) {
    node.addEventListener(kind, release, { passive: true });
  }
  return () => {
    for (const kind of USER_SCROLL) {
      node.removeEventListener(kind, release);
    }
  };
}

/**
 * Each search hit opened (`opening`) lets go of the latest output and holds the transcript there, its own scrolling
 * to the end included, until the user scrolls or jumps.
 */
function useHold({ opening, items, pane, pinnedRef, heldRef, setPaused }: Hold) {
  const [opened, setOpened] = useState(opening);
  if (opened !== opening) {
    setOpened(opening);
    if (opening) {
      setPaused((before) => before ?? items);
    }
  }
  useLayoutEffect(() => {
    if (opening) {
      pinnedRef.current = null;
      heldRef.current = true;
    }
  }, [opening, pinnedRef, heldRef]);
  useEffect(() => releaseOnScroll({ pane, heldRef }), [pane, heldRef]);
}

/** A transcript follows its latest output unless a search hit opens in it. */
function useFollow(items: Item[], sending: boolean, opening: number) {
  const pane = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef<Position | null>(opening ? null : { top: 0, bottom: 0 });
  const heldRef = useRef(opening > 0);
  const [paused, setPaused] = useState<Item[] | null>(opening ? items : null);
  useHold({ opening, items, pane, pinnedRef, heldRef, setPaused });
  const jump = useCallback(() => {
    const node = pane.current;
    if (node) {
      heldRef.current = false;
      node.scrollTop = node.scrollHeight;
      pinnedRef.current = position(node);
      setPaused(null);
    }
  }, [heldRef]);
  useLayoutEffect(() => {
    if (sending) {
      jump();
    }
  }, [jump, sending]);
  useLayoutEffect(() => observeSize(pane.current, pinnedRef, jump), [jump]);
  const check = () => {
    const node = pane.current;
    if (!node?.clientHeight || stillPinned(pinnedRef.current, node)) {
      return;
    }
    const current = position(node);
    const live = !heldRef.current && node.scrollHeight - current.bottom < 24;
    pinnedRef.current = live ? current : null;
    setPaused((before) => (live ? null : (before ?? items)));
  };
  return { pane, paused, jump, check, pinnedRef, heldRef };
}

interface StatusProps extends Pick<ThreadProps, "detail" | "mood"> {
  notice: string;
  expanded: boolean;
}
interface ElapsedProps {
  start: number;
}
function elapsed(seconds: number) {
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}m${twoDigits(seconds % 60)}s`
    : `${Math.floor(minutes / 60)}h${twoDigits(minutes % 60)}m`;
}

function Elapsed({ start }: ElapsedProps) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return <time>{elapsed(seconds)}</time>;
}

function status({ session }: SessionDetail) {
  if (session.busyElsewhere) {
    return "open elsewhere";
  }
  if (!session.attached && session.state === "closed") {
    return "saved";
  }
  return session.status || session.state;
}

function Status({ detail, mood }: Pick<ThreadProps, "detail" | "mood">) {
  const { session, items } = detail;
  const live = ["running", "starting", "waiting"].includes(session.state);
  const start = items.findLast((item) => item.kind === "user")?.at ?? session.updatedAt;
  return (
    <>
      <Mascot mood={mood} />
      <span className={`trim thread-state ${session.state}`} title={session.status}>
        {status(detail)}
      </span>
      {live && <Elapsed start={start} />}
    </>
  );
}

function Expand({ expanded }: Pick<StatusProps, "expanded">) {
  const label = expanded ? "collapse all" : "expand all";
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={expanded}
      onClick={() => dispatch("thread.expand")}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        stroke="currentColor"
        fill="none"
        strokeWidth="1.5"
        aria-hidden="true"
      >
        <path d={expanded ? "M4 1l4 4 4-4M4 15l4-4 4 4" : "M4 5l4-4 4 4M4 11l4 4 4-4"} />
      </svg>
    </button>
  );
}

function Controls({ expanded, detail }: Pick<StatusProps, "expanded" | "detail">) {
  const hasWork = detail.items.some((item) => item.kind === "tool" || item.kind === "reasoning");

  return (
    <div className="thread-actions">
      {hasWork && <Expand expanded={expanded} />}
      <button
        type="button"
        aria-label="timeline"
        title="timeline"
        onClick={() => dispatch("thread.timeline")}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          aria-hidden="true"
        >
          <path d="M3 2v12M6 3h8M6 8h5M6 13h8" />
        </svg>
      </button>
      <button
        type="button"
        aria-label="find in transcript"
        title="find in transcript"
        onClick={() => dispatch("thread.find")}
      >
        <Icon name="search" size={16} />
      </button>
    </div>
  );
}

interface JumpProps {
  onClick: () => void;
  updated: boolean;
}

function hasNewOutput(previous: Item[], items: Item[]) {
  if (previous === items) {
    return false;
  }
  if (previous.length !== items.length) {
    return true;
  }
  return previous.some((item, index) => {
    const next = items[index];
    if (item.kind === "user" && next?.kind === "user") {
      return item.id !== next.id || item.text !== next.text;
    }
    return item !== next;
  });
}

function Jump({ onClick, updated }: JumpProps) {
  return (
    <button type="button" className="thread-jump" aria-label="jump to latest" onClick={onClick}>
      <Icon name="down" size={15} />
      <span>{updated ? "new output" : "latest"}</span>
    </button>
  );
}

/** Part of the pane a page key scrolls by; the rest stays in view. */
const PAGE_SHARE = 0.9;

interface LogProps extends StatusProps {
  hidden: boolean;
  sending: boolean;
  finding: boolean;
  /** the search hit opened in this transcript, 0 for none */
  opening: number;
}
function pauseForToggle(event: React.MouseEvent, pin: Hold["pinnedRef"], check: () => void) {
  if (event.target instanceof Element && event.target.closest(".thread-run button")) {
    pin.current = null;
    requestAnimationFrame(check);
  }
}

function useScrollCommands(follow: ReturnType<typeof useFollow>) {
  const { pane, pinnedRef, heldRef, jump, check } = follow;
  const showPage = useRef<ShowPage>(null);
  const latest = useCallback(() => {
    showPage.current?.("latest");
    jump();
  }, [jump]);
  const scrollTo = (node: HTMLDivElement, top: number) => {
    heldRef.current = false;
    node.scrollTop = top;
    check();
  };
  useAction((id) => {
    const node = pane.current;
    if (!node?.clientHeight) {
      return;
    }
    if (id === "thread.pageUp" || id === "thread.pageDown") {
      const page = node.clientHeight * PAGE_SHARE;
      scrollTo(node, node.scrollTop + (id === "thread.pageUp" ? -page : page));
    } else if (id === "thread.first") {
      pinnedRef.current = null;
      flushSync(() => showPage.current?.("first"));
      scrollTo(node, 0);
    } else if (id === "thread.latest") {
      latest();
    }
  });
  return { showPage, latest };
}

function Log({ detail, notice, mood, expanded, hidden, sending, finding, opening }: LogProps) {
  const { items, session } = detail;
  const follow = useFollow(items, sending, opening);
  const { pane, paused, check, pinnedRef } = follow;
  const { showPage, latest } = useScrollCommands(follow);
  return (
    <div
      className="scroll thread-scroll"
      ref={pane}
      tabIndex={-1}
      hidden={hidden}
      onScroll={check}
      onClickCapture={(event) => pauseForToggle(event, pinnedRef, check)}
    >
      <div className="messages" data-provider={session.provider}>
        <History
          ref={showPage}
          profile={session.profile}
          items={items}
          expanded={expanded}
          finding={finding}
          live={session.state === "running"}
        />
        <footer>
          <Status detail={detail} mood={mood} />
          {paused && <Jump onClick={latest} updated={hasNewOutput(paused, items)} />}
          <span role="status" className="trim">
            {notice}
          </span>
          <Controls expanded={expanded} detail={detail} />
        </footer>
      </div>
    </div>
  );
}

interface WorkProps extends Pick<ThreadProps, "desk"> {
  rows: WorkItem[];
}

function TaskRows({ rows, desk }: WorkProps) {
  return (
    <ol className="task-list" aria-label="work items">
      {rows.map(({ key, status, title, activity, worker }) => {
        const content = (
          <>
            <span className={status}>{status}</span>
            <span className="trim" title={title}>
              {title}
            </span>
            {activity && (
              <span className="trim" title={activity}>
                {activity}
              </span>
            )}
          </>
        );
        return (
          <li key={key}>
            {worker ? (
              <button type="button" onClick={() => void desk.select(worker)}>
                {content}
              </button>
            ) : (
              <div>{content}</div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

const TaskList = memo(TaskRows);

export function Thread({ detail, mood, desk }: ThreadProps) {
  const { mode, timeline, close, find } = useView(desk, detail);
  const expanded = useExpanded(desk, detail.session.id);
  const tasks = mode === "transcript" ? desk.snapshot().tasks : null;
  const shown = tasks ? { ...detail, items: tasks.messages } : detail;
  const { notice, copy } = useClipboard(desk, detail.items);

  return (
    <Clipboard value={copy}>
      {mode === "find" && <Find key={find.seq} onClose={close} query={find.query} row={find.row} />}
      {timeline && (
        <Timeline
          opening={mode === "timeline"}
          items={detail.items}
          notice={notice}
          onClose={close}
        />
      )}
      {tasks && <TaskList rows={tasks.rows} desk={desk} />}
      <Log
        mood={mood}
        detail={shown}
        notice={notice}
        expanded={expanded}
        hidden={timeline}
        finding={mode === "find"}
        opening={find.seq}
        sending={mode === "transcript" && desk.snapshot().sending.has(detail.session.id)}
      />
      <Prompts desk={desk} prompts={detail.prompts} hidden={mode !== "transcript"} />
    </Clipboard>
  );
}

interface PromptsProps {
  desk: Workspace;
  prompts: PendingPrompt[];
  hidden: boolean;
}

function Prompts({ desk, prompts, hidden }: PromptsProps) {
  if (!prompts.length) {
    return null;
  }
  return (
    <div className="thread-prompts" hidden={hidden}>
      {prompts.map((prompt, index) => (
        <Prompt key={prompt.id} prompt={prompt} desk={desk} first={index === 0} />
      ))}
    </div>
  );
}

interface PromptProps {
  prompt: PendingPrompt;
  desk: Workspace;
  first: boolean;
}

function useChoice({ prompt, desk }: PromptProps) {
  const { sessionId, id: promptId, options } = prompt;
  const choose = (optionId: string) => void desk.respond({ sessionId, promptId, optionId });
  useAction((id, seen = requestKey(prompt)) => {
    if (id !== "prompt.accept" && id !== "prompt.deny") {
      return;
    }
    if (seen === requestKey(prompt) && seen === visibleRequest()) {
      const kinds = id === "prompt.accept" ? ["allow", "answer"] : ["deny"];
      const option = options.find((entry) => kinds.includes(entry.kind));
      if (option) {
        choose(option.id);
      }
    }
  });
  return choose;
}

function Prompt(props: PromptProps) {
  const { prompt, desk, first } = props;
  const choose = useChoice(props);
  return (
    <section className="prompt" data-request={requestKey(prompt)}>
      <strong>
        {prompt.kind === "permission" ? (
          <Icon name="shield" size={16} />
        ) : (
          <span aria-hidden="true">?</span>
        )}
        {prompt.title}
      </strong>
      {prompt.detail && <pre>{prompt.detail}</pre>}
      {prompt.kind === "question" && <Answer prompt={prompt} desk={desk} />}
      {prompt.options.map((option, index) => (
        <button
          type="button"
          key={option.id}
          className={option.kind}
          disabled={!desk.canRespond()}
          onClick={() => choose(option.id)}
        >
          {first && <kbd aria-hidden="true">/{index + 1}</kbd>}
          {prompt.kind === "permission" ? option.label.toLowerCase() : option.label}
        </button>
      ))}
    </section>
  );
}

function Answer({ prompt, desk }: Pick<PromptProps, "prompt" | "desk">) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const text = new FormData(event.currentTarget).get("answer");
        if (typeof text === "string" && text.trim()) {
          void desk.respond({
            sessionId: prompt.sessionId,
            promptId: prompt.id,
            optionId: "text",
            text,
          });
        }
      }}
    >
      <input
        required
        name="answer"
        aria-label="answer"
        placeholder="answer…"
        defaultValue={desk.answers.get(promptKey(prompt))}
        onChange={(event) => desk.answers.set(promptKey(prompt), event.target.value)}
      />
      <button type="submit" disabled={!desk.canRespond()}>
        reply
      </button>
    </form>
  );
}
