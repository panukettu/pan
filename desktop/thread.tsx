import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { Item, PendingPrompt, SessionDetail, TranscriptHit } from "../src/client/client.ts";
import { twoDigits } from "../src/shared/format.ts";
import { locateHit } from "../src/shared/transcript-search.ts";
import { dispatch, requestVisible, useAction } from "./actions.ts";
import type { Workspace } from "./desk.ts";
import { focusComposer } from "./focus.ts";
import { Icon } from "./icons.tsx";
import { Mascot, type Mood } from "./mascot.tsx";
import { Clipboard, useClipboard } from "./thread-clipboard.ts";
import { Find } from "./thread-find.tsx";
import { Timeline } from "./thread-timeline.tsx";
import { History } from "./thread-work.tsx";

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

function initialMode(desk: Workspace, hit: TranscriptHit | null): Mode {
  if (hit) {
    return "find";
  }
  return timelines.has(desk) ? "restoredTimeline" : "transcript";
}

/** The search hit this session's transcript opens at: what find starts with, and the message it came from. */
function useHit(desk: Workspace, { session, items }: SessionDetail) {
  const { found } = desk.snapshot();
  const hit = found?.sessionId === session.id ? found : null;
  const row = useMemo(() => (hit ? locateHit(items, hit) : null), [items, hit]);
  const query = hit ? hit.excerpt.slice(hit.start, hit.end) : "";
  return { hit, find: { key: hit ? `${hit.at}:${hit.excerpt}` : "", query, row } };
}

function useView(desk: Workspace, detail: SessionDetail) {
  const { hit, find } = useHit(desk, detail);
  const [mode, setMode] = useState<Mode>(() => initialMode(desk, hit));
  const timeline = mode === "timeline" || mode === "restoredTimeline";

  const close = useCallback(() => {
    timelines.delete(desk);
    desk.clearFound();
    setMode("transcript");
    focusComposer({ force: true });
  }, [desk]);
  useClose(mode, close);

  useAction((id) => {
    if (id === "thread.find") {
      timelines.delete(desk);
      setMode("find");
      document.querySelector<HTMLInputElement>(".thread-find input")?.select();
    }
    if (id === "thread.timeline") {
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

/** A transcript follows its latest output unless it opens at a search hit. */
function useFollow(items: Item[], sending: boolean, atHit: boolean) {
  const pane = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef<Position | null>(atHit ? null : { top: 0, bottom: 0 });
  const [paused, setPaused] = useState<Item[] | null>(atHit ? items : null);
  const jump = useCallback(() => {
    const node = pane.current;
    if (node) {
      node.scrollTop = node.scrollHeight;
      pinnedRef.current = position(node);
      setPaused(null);
    }
  }, []);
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
    const live = node.scrollHeight - current.bottom < 24;
    pinnedRef.current = live ? current : null;
    setPaused((before) => (live ? null : (before ?? items)));
  };
  return { pane, paused, jump, check, pinnedRef };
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

function Jump({ onClick, updated }: JumpProps) {
  return (
    <button type="button" className="thread-jump" aria-label="jump to latest" onClick={onClick}>
      <Icon name="down" size={15} />
      <span>{updated ? "new output" : "latest"}</span>
    </button>
  );
}

interface LogProps extends StatusProps {
  hidden: boolean;
  sending: boolean;
  finding: boolean;
}
function Log({ detail, notice, mood, expanded, hidden, sending, finding }: LogProps) {
  const { items, session } = detail;
  const { pane, paused, jump, check, pinnedRef } = useFollow(items, sending, finding);
  return (
    <div
      className="scroll thread-scroll"
      ref={pane}
      hidden={hidden}
      onScroll={check}
      onClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest(".thread-run button")) {
          pinnedRef.current = null;
          requestAnimationFrame(check);
        }
      }}
    >
      <div className="messages" data-provider={session.provider}>
        <History
          profile={session.profile}
          items={items}
          expanded={expanded}
          finding={finding}
          live={session.state === "running"}
        />
        <footer>
          <Status detail={detail} mood={mood} />
          {paused && <Jump onClick={jump} updated={paused !== items} />}
          <span role="status" className="trim">
            {notice}
          </span>
          <Controls expanded={expanded} detail={detail} />
        </footer>
      </div>
    </div>
  );
}

export function Thread({ detail, mood, desk }: ThreadProps) {
  const { mode, timeline, close, find } = useView(desk, detail);
  const expanded = useExpanded(desk, detail.session.id);
  const { notice, copy } = useClipboard(desk, detail.items);

  return (
    <Clipboard value={copy}>
      {mode === "find" && <Find key={find.key} onClose={close} query={find.query} row={find.row} />}
      {timeline && (
        <Timeline
          opening={mode === "timeline"}
          items={detail.items}
          notice={notice}
          onClose={close}
        />
      )}
      <Log
        mood={mood}
        detail={detail}
        notice={notice}
        expanded={expanded}
        hidden={timeline}
        finding={mode === "find"}
        sending={mode === "transcript" && desk.snapshot().sending.has(detail.session.id)}
      />
      {detail.prompts.length > 0 && (
        <div className="thread-prompts" hidden={mode !== "transcript"}>
          {detail.prompts.map((prompt, index) => (
            <Prompt key={prompt.id} prompt={prompt} desk={desk} first={index === 0} />
          ))}
        </div>
      )}
    </Clipboard>
  );
}

interface PromptProps {
  prompt: PendingPrompt;
  desk: Workspace;
  first: boolean;
}

function useChoice({ prompt, desk, first }: PromptProps) {
  const { sessionId, id: promptId, options } = prompt;
  const choose = (optionId: string) => void desk.respond({ sessionId, promptId, optionId });
  useAction((id) => {
    if (first && (id === "prompt.accept" || id === "prompt.deny") && requestVisible()) {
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
    <section className="prompt">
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
      <input required name="answer" aria-label="answer" placeholder="answer…" />
      <button type="submit" disabled={!desk.canRespond()}>
        reply
      </button>
    </form>
  );
}
