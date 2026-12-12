import { memo, useCallback, useRef } from "react";

import type { Item, MdBlock, MdSpan, PendingPrompt, SessionDetail } from "../src/client/client.ts";
import { parseMarkdown } from "../src/shared/markdown.ts";
import { webLink } from "./bridge.ts";
import type { Workspace } from "./desk.ts";
import { Mascot, type Mood } from "./mascot.tsx";

function Span({ text, style, url }: MdSpan) {
  if (url && webLink(url)) {
    return (
      <button type="button" className="link" data-url={url} title={url}>
        {text}
      </button>
    );
  }
  return (
    <span className={style}>
      {text}
      {url && url !== text && ` (${url})`}
    </span>
  );
}

interface BlockProps {
  block: MdBlock;
}
function Block({ block }: BlockProps) {
  if (block.kind === "code") {
    return <pre>{block.lines.join("\n")}</pre>;
  }
  if (block.kind === "rule") {
    return <hr />;
  }
  if (block.kind === "blank") {
    return null;
  }
  return (
    <p
      className={block.kind}
      style={block.kind === "item" ? { paddingLeft: `${block.depth}em` } : undefined}
    >
      {block.kind === "item" && `${block.marker} `}
      {block.spans.map((span, index) => (
        <Span {...span} key={index} />
      ))}
    </p>
  );
}

interface EntryProps {
  item: Item;
  profile: string;
}
function Entry({ item, profile }: EntryProps) {
  if (item.kind === "tool") {
    return (
      <details className={item.status}>
        <summary>
          {item.name} · {item.summary}
        </summary>
        <pre>{item.output}</pre>
      </details>
    );
  }
  if (item.kind === "reasoning") {
    return (
      <details>
        <summary>reasoning</summary>
        {item.text}
      </details>
    );
  }
  if (item.kind === "notice") {
    return <p className={item.level}>{item.text}</p>;
  }
  if (item.kind === "user") {
    return <article className="user">{item.text}</article>;
  }
  return (
    item.text && (
      <article>
        <b>{profile}</b>
        {parseMarkdown(item.text).map((block, index) => (
          <Block key={index} block={block} />
        ))}
      </article>
    )
  );
}

const Message = memo(Entry);

interface ThreadProps {
  detail: SessionDetail;
  mood: Mood;
  desk: Workspace;
}
function pinPosition(pane: HTMLElement) {
  const remaining = pane.scrollHeight - pane.scrollTop - pane.clientHeight;
  return remaining < 48 ? pane.scrollTop : null;
}

function useScroll() {
  const pinned = useRef<number | null>(0);
  const ref = useCallback((pane: HTMLDivElement | null) => {
    if (!pane?.firstElementChild) {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      if (pinned.current !== null) {
        pane.scrollTop = pane.scrollHeight;
        pinned.current = pane.scrollTop;
      }
    });
    observer.observe(pane);
    observer.observe(pane.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return {
    ref,
    onClickCapture: (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.target instanceof Element && event.target.closest("summary")) {
        const pane = event.currentTarget;
        pinned.current = null;
        requestAnimationFrame(() => {
          pinned.current = pinPosition(pane);
        });
      }
    },
    onScroll: (event: React.UIEvent<HTMLDivElement>) => {
      const pane = event.currentTarget;
      if (pane.scrollTop !== pinned.current) {
        pinned.current = pinPosition(pane);
      }
    },
  };
}

export function Thread({ detail, mood, desk }: ThreadProps) {
  const { session, items, prompts } = detail;
  const scroll = useScroll();
  return (
    <>
      <div className="scroll" {...scroll}>
        <div className="messages">
          {items.map((item) => (
            <Message item={item} key={item.id} profile={session.profile} />
          ))}
          <footer>
            <Mascot mood={mood} />
            <span className="trim">{session.status || session.state}</span>
          </footer>
        </div>
      </div>
      {prompts.map((prompt) => (
        <Prompt key={prompt.id} prompt={prompt} desk={desk} />
      ))}
    </>
  );
}

interface PromptProps {
  prompt: PendingPrompt;
  desk: Workspace;
}
function Prompt({ prompt, desk }: PromptProps) {
  return (
    <section className="prompt">
      <strong>{prompt.title}</strong>
      {prompt.detail && <pre>{prompt.detail}</pre>}
      {prompt.kind === "question" && <Answer prompt={prompt} desk={desk} />}
      {prompt.options.map((option) => (
        <button
          type="button"
          key={option.id}
          disabled={!desk.canRespond()}
          onClick={() =>
            void desk.respond({
              sessionId: prompt.sessionId,
              promptId: prompt.id,
              optionId: option.id,
            })
          }
        >
          {prompt.kind === "permission" ? option.label.toLowerCase() : option.label}
        </button>
      ))}
    </section>
  );
}

function Answer({ prompt, desk }: PromptProps) {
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
